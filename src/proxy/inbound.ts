import { createHmac, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import { z } from "zod";
import { TenantStore } from "../tenants/store.js";
import type { TypedApp } from "./types.js";
import { fetchToPublicUrl } from "./urls.js";

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: string;
  }
}

const inboundBody = z
  .object({
    event: z.string(),
    sessionId: z.string(),
    timestamp: z.string().optional(),
    data: z.unknown().optional(),
  })
  .passthrough()
  .describe("Gateway webhook delivery { event, sessionId, timestamp, data } + X-Webhook-Signature header");

export interface InboundDeps {
  store: TenantStore;
  forwardTimeoutMs?: number;
  maxRetries?: number;
  allowPrivateCallbacks?: boolean;
}

const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_RETRIES = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Verifies the gateway's `sha256=<hmac>` header against the raw JSON bytes. */
export function verifyWebhookSignature(rawBody: string, secret: string, presented: string | undefined): boolean {
  if (!presented || !presented.startsWith("sha256=")) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(presented, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Gateway webhook target. Answers fast (202/known outcomes) and forwards
 * asynchronously so a slow tenant can never block deliveries.
 */
export async function registerInboundRoute(app: TypedApp, deps: InboundDeps): Promise<void> {
  const { store } = deps;
  const timeoutMs = deps.forwardTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = deps.maxRetries ?? DEFAULT_RETRIES;
  const allowPrivate = deps.allowPrivateCallbacks ?? false;

  // Capture raw bytes for HMAC before the JSON parser consumes the stream.
  app.addHook("preParsing", async (request, _reply, payload) => {
    if (!request.raw.url?.startsWith("/v1/inbound/gateway")) return payload;
    const chunks: Buffer[] = [];
    for await (const chunk of payload) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    request.rawBody = raw.toString("utf8");
    return Readable.from([raw]);
  });

  async function forward(tenantId: string, inboundUrl: string, payload: unknown): Promise<void> {
    let attempt = 0;
    for (;;) {
      attempt += 1;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchToPublicUrl(
          inboundUrl,
          {
            method: "POST",
            headers: { "content-type": "application/json", "x-tenant-id": tenantId },
            body: JSON.stringify(payload),
            signal: controller.signal,
          },
          { allowPrivate },
        );
        clearTimeout(timer);
        if (res.ok) {
          await store.logEvent(tenantId, "inbound.forwarded", `attempt=${attempt} status=${res.status}`).catch(() => undefined);
          return;
        }
        await store.logEvent(tenantId, "inbound.attempt_failed", `attempt=${attempt} status=${res.status}`).catch(() => undefined);
      } catch (err) {
        clearTimeout(timer);
        const message = err instanceof Error ? err.message : "unknown";
        await store.logEvent(tenantId, "inbound.attempt_failed", `attempt=${attempt} ${message}`).catch(() => undefined);
      }
      if (attempt > maxRetries) break;
      await sleep(1000 * 2 ** (attempt - 1));
    }
    await store.logEvent(tenantId, "inbound.failed", `attempts=${attempt}`).catch(() => undefined);
  }

  await app.route({
    method: "POST",
    url: "/v1/inbound/gateway",
    schema: {
      tags: ["inbound"],
      summary: "Gateway webhook receiver (HMAC-verified, then relayed)",
      body: inboundBody,
      response: {
        202: z.object({ received: z.literal(true) }),
        403: z.object({ error: z.object({ code: z.string(), message: z.string() }) }),
      },
    },
    handler: async (request, reply) => {
      const { event, sessionId } = request.body as { event: string; sessionId: string };
      const mapping = await store.findBySessionId(sessionId);
      if (!mapping) {
        return reply.status(202).send({ received: true as const });
      }
      if (mapping.webhookSecret) {
        const signature = request.headers["x-webhook-signature"];
        const presented = Array.isArray(signature) ? signature[0] : signature;
        if (!verifyWebhookSignature(request.rawBody ?? "", mapping.webhookSecret, presented)) {
          await store.logEvent(mapping.tenantId, "inbound.rejected", "bad or missing signature").catch(() => undefined);
          return reply.status(403).send({ error: { code: "FORBIDDEN", message: "Invalid webhook signature" } });
        }
      }
      if (!mapping.webhookSecret) {
        // Fail closed: a consumer is configured but no secret exists to verify against.
        // (Secrets are issued at ensure time; a backfill migration covers older rows.)
        await store.logEvent(mapping.tenantId, "inbound.rejected", "no webhook secret configured").catch(() => undefined);
        return reply.status(403).send({ error: { code: "FORBIDDEN", message: "Webhook secret not configured" } });
      }
      if (!mapping.inboundUrl) {
        await store.logEvent(mapping.tenantId, "inbound.dropped", "no inboundUrl configured").catch(() => undefined);
        return reply.status(202).send({ received: true as const });
      }
      const { secret: _secret, ...rest } = request.body as Record<string, unknown>;
      void _secret;
      void forward(mapping.tenantId, mapping.inboundUrl, {
        tenantId: mapping.tenantId,
        event,
        payload: rest,
      });
      return reply.status(202).send({ received: true as const });
    },
  });
}

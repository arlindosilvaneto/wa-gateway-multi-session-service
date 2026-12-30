import type { TypedApp } from "./types.js";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import { errorBody, GatewayError } from "../errors.js";
import type { GatewayClient } from "../gateway/client.js";
import { RecipientUnreachableError, resolveRecipientJid } from "../gateway/recipients.js";
import { TenantStore } from "../tenants/store.js";
import { requireTenantToken } from "./auth.js";

const jidParam = z.object({
  tenantId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  jid: z.string().min(1).max(120),
});

const errorEnvelope = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    upstream: z.object({ status: z.number(), body: z.unknown() }).optional(),
  }),
});

export interface MessageRouteDeps {
  config: AppConfig;
  store: TenantStore;
  gateway: GatewayClient;
}

export async function registerMessageRoutes(app: TypedApp, deps: MessageRouteDeps): Promise<void> {
  const { config, store, gateway } = deps;
  const tenantApi = requireTenantToken(store, "api", "both");

  // POST /v1/tenants/:tenantId/messages/:jid/send — verbatim pass-through.
  app.route({
    method: "POST",
    url: "/v1/tenants/:tenantId/messages/:jid/send",
    preHandler: [tenantApi],
    schema: {
      tags: ["messages"],
      summary: "Send a message (payload forwarded verbatim)",
      security: [{ tenantToken: [] }],
      params: jidParam,
      body: z.object({}).passthrough().describe("Gateway message payload, e.g. { message: { text } }"),
      response: { 200: z.object({}).passthrough(), 400: errorEnvelope, 404: errorEnvelope, 502: errorEnvelope },
    },
    handler: async (request, reply) => {
      const mapping = await store.getTenant(request.params.tenantId);
      if (!mapping) return reply.status(404).send(errorBody("TENANT_UNKNOWN", "No session mapped for this tenant"));
      let jid: string;
      try {
        const resolved = await resolveRecipientJid(gateway, mapping.sessionId, request.params.jid);
        jid = resolved.jid;
        if (!resolved.verified) {
          await store.logEvent(mapping.tenantId, "message.unverified_recipient", jid);
        }
      } catch (err) {
        if (err instanceof RecipientUnreachableError) {
          return reply.status(400).send(errorBody("RECIPIENT_UNREACHABLE", err.message));
        }
        throw err;
      }
      try {
        const res = await gateway.post<Record<string, unknown>>(`/messages/${encodeURIComponent(mapping.sessionId)}/${encodeURIComponent(jid)}/send`, request.body);
        await store.logEvent(mapping.tenantId, "message.sent");
        return res;
      } catch (err) {
        if (err instanceof GatewayError) {
          return reply
            .status(502)
            .send(errorBody("UPSTREAM_ERROR", "Gateway send failed", { status: err.status, body: err.body }));
        }
        throw err;
      }
    },
  });

  // POST /v1/tenants/:tenantId/messages/:jid/media — multipart pass-through.
  app.route({
    method: "POST",
    url: "/v1/tenants/:tenantId/messages/:jid/media",
    preHandler: [tenantApi],
    schema: {
      tags: ["messages"],
      summary: "Send media (multipart, capped at MEDIA_MAX_BYTES)",
      security: [{ tenantToken: [] }],
      params: jidParam,
      consumes: ["multipart/form-data"],
      response: { 200: z.object({}).passthrough(), 400: errorEnvelope, 404: errorEnvelope, 502: errorEnvelope },
    },
    handler: async (request, reply) => {
      const mapping = await store.getTenant(request.params.tenantId);
      if (!mapping) return reply.status(404).send(errorBody("TENANT_UNKNOWN", "No session mapped for this tenant"));
      const file = await request.file();
      if (!file) return reply.status(400).send(errorBody("BAD_REQUEST", "Multipart field 'file' is required"));
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of file.file) {
        size += (chunk as Buffer).length;
        if (size > config.MEDIA_MAX_BYTES) {
          return reply.status(400).send(errorBody("BAD_REQUEST", `Media exceeds MEDIA_MAX_BYTES (${config.MEDIA_MAX_BYTES})`));
        }
        chunks.push(chunk as Buffer);
      }
      const fields = file.fields as unknown as Record<string, { value?: unknown } | undefined>;
      const stringFields: Array<[string, string]> = [];
      for (const [name, field] of Object.entries(fields)) {
        if (name === "file") continue;
        const v = field && "value" in field ? (field as { value?: unknown }).value : undefined;
        if (typeof v === "string") stringFields.push([name, v]);
      }
      const form = new FormData();
      // Preserve the client-declared part mimetype instead of defaulting to octet-stream.
      form.append("file", new Blob([Buffer.concat(chunks)], { type: file.mimetype }), file.filename);
      for (const [name, value] of stringFields) form.append(name, value);
      if (!stringFields.some(([name]) => name === "type")) form.append("type", "image");
      let jid: string;
      try {
        const resolved = await resolveRecipientJid(gateway, mapping.sessionId, request.params.jid);
        jid = resolved.jid;
        if (!resolved.verified) {
          await store.logEvent(mapping.tenantId, "message.unverified_recipient", jid);
        }
      } catch (err) {
        if (err instanceof RecipientUnreachableError) {
          return reply.status(400).send(errorBody("RECIPIENT_UNREACHABLE", err.message));
        }
        throw err;
      }
      try {
        const res = await fetch(
          `${config.GATEWAY_BASE_URL.replace(/\/+$/, "")}/messages/${encodeURIComponent(mapping.sessionId)}/${encodeURIComponent(jid)}/media`,
          { method: "POST", headers: { "X-API-Key": config.GATEWAY_API_KEY }, body: form },
        );
        const text = await res.text().catch(() => "");
        let payload: unknown = text;
        try {
          payload = text ? (JSON.parse(text) as unknown) : null;
        } catch {
          payload = text;
        }
        if (!res.ok) {
          return reply
            .status(502)
            .send(errorBody("UPSTREAM_ERROR", "Gateway media send failed", { status: res.status, body: payload }));
        }
        await store.logEvent(mapping.tenantId, "media.sent");
        return payload as Record<string, unknown>;
      } catch (err) {
        return reply.status(502).send(errorBody("UPSTREAM_ERROR", "Gateway media send failed", { status: 0, body: String(err) }));
      }
    },
  });

  // GET /v1/tenants/:tenantId/media/:messageId — stream gateway bytes through.
  app.route({
    method: "GET",
    url: "/v1/tenants/:tenantId/media/:messageId",
    preHandler: [tenantApi],
    schema: {
      tags: ["messages"],
      summary: "Fetch inbound media bytes (streamed, never stored)",
      security: [{ tenantToken: [] }],
      params: z.object({
        tenantId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
        messageId: z.string().min(1).max(200),
      }),
      response: { 200: z.unknown().describe("Binary media bytes"), 404: errorEnvelope, 502: errorEnvelope },
    },
    handler: async (request, reply) => {
      const mapping = await store.getTenant(request.params.tenantId);
      if (!mapping) return reply.status(404).send(errorBody("TENANT_UNKNOWN", "No session mapped for this tenant"));
      try {
        const { contentType, body } = await gateway.getBinary(
          `/messages/${encodeURIComponent(mapping.sessionId)}/download/${encodeURIComponent(request.params.messageId)}/media`,
        );
        if (!body) {
          return reply.status(502).send(errorBody("UPSTREAM_ERROR", "Gateway returned no media body", { status: 200, body: null }));
        }
        // Buffer bounded by the cap so an unbounded upstream body cannot exhaust memory.
        const reader = body.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > config.MEDIA_MAX_BYTES) {
            await reader.cancel().catch(() => undefined);
            return reply
              .status(502)
              .send(errorBody("UPSTREAM_ERROR", `Media exceeds MEDIA_MAX_BYTES (${config.MEDIA_MAX_BYTES})`, { status: 200, body: null }));
          }
          chunks.push(value);
        }
        if (contentType) reply.header("content-type", contentType);
        await store.logEvent(mapping.tenantId, "media.fetched");
        return reply.send(Buffer.concat(chunks));
      } catch (err) {
        if (err instanceof GatewayError) {
          return reply
            .status(502)
            .send(errorBody("UPSTREAM_ERROR", "Gateway media fetch failed", { status: err.status, body: err.body }));
        }
        throw err;
      }
    },
  });
}

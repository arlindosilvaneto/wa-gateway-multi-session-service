import { toBuffer } from "qrcode";
import type { TypedApp } from "./types.js";
import { z } from "zod";
import { errorBody } from "../errors.js";
import { fetchQr } from "../gateway/sessions.js";
import type { GatewayClient } from "../gateway/client.js";
import { TenantStore } from "../tenants/store.js";
import { tenantPage } from "../ui/pages.js";

const tenantIdParam = z.object({
  tenantId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
});

const tokenQuery = z.object({ token: z.string().min(1) });

const errorEnvelope = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    upstream: z.object({ status: z.number(), body: z.unknown() }).optional(),
  }),
});

export interface UiDeps {
  store: TenantStore;
  gateway: GatewayClient;
}

async function verifyQueryToken(store: TenantStore, tenantId: string, token: string): Promise<boolean> {
  const cred = await store.verifyToken(token);
  if (!cred || cred.tenantId !== tenantId) return false;
  return cred.scope === "both" || cred.scope === "ui";
}

export async function registerUiRoutes(app: TypedApp, deps: UiDeps): Promise<void> {
  const { store, gateway } = deps;

  app.route({
    method: "GET",
    url: "/ui/tenants/:tenantId",
    schema: {
      tags: ["ui"],
      summary: "Tenant pairing page (token in ?token=)",
      security: [{ tenantToken: [] }],
      params: tenantIdParam,
      querystring: tokenQuery,
      response: { 200: z.string().describe("HTML pairing page"), 401: errorEnvelope, 404: errorEnvelope },
    },
    handler: async (request, reply) => {
      const mapping = await store.getTenant(request.params.tenantId);
      if (!mapping) return reply.status(404).send(errorBody("TENANT_UNKNOWN", "No session mapped for this tenant"));
      const ok = await verifyQueryToken(store, mapping.tenantId, request.query.token);
      if (!ok) return reply.status(401).send(errorBody("UNAUTHORIZED", "Valid tenant UI token required"));
      reply.header("content-type", "text/html; charset=utf-8");
      reply.header("cache-control", "no-store");
      reply.header("referrer-policy", "no-referrer");
      return reply.send(tenantPage({ tenantId: mapping.tenantId, displayName: mapping.displayName, desiredState: mapping.desiredState }));
    },
  });

  app.route({
    method: "GET",
    url: "/ui/tenants/:tenantId/qr.png",
    schema: {
      tags: ["ui"],
      summary: "Pairing QR as PNG (auto-refresh friendly)",
      security: [{ tenantToken: [] }],
      params: tenantIdParam,
      querystring: tokenQuery,
      response: { 200: z.unknown().describe("PNG image bytes"), 401: errorEnvelope, 404: errorEnvelope, 502: errorEnvelope },
    },
    handler: async (request, reply) => {
      const mapping = await store.getTenant(request.params.tenantId);
      if (!mapping) return reply.status(404).send(errorBody("TENANT_UNKNOWN", "No session mapped for this tenant"));
      const ok = await verifyQueryToken(store, mapping.tenantId, request.query.token);
      if (!ok) return reply.status(401).send(errorBody("UNAUTHORIZED", "Valid tenant UI token required"));
      const { status, qr } = await fetchQr(gateway, mapping.sessionId);
      if (!qr) {
        return reply.status(404).send(errorBody("NOT_FOUND", `No QR available while status is ${status}`));
      }
      const png = await toBuffer(qr, { type: "png", width: 256, margin: 1 });
      reply.header("content-type", "image/png");
      reply.header("cache-control", "no-store");
      reply.header("referrer-policy", "no-referrer");
      return reply.send(png);
    },
  });
}

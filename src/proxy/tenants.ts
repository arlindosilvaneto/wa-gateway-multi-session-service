import type { TypedApp } from "./types.js";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import { errorBody, GatewayError } from "../errors.js";
import type { GatewayClient } from "../gateway/client.js";
import { fetchQr, fetchSession, normalizeStatus, performAction } from "../gateway/sessions.js";
import { ensureInboundWebhook } from "../gateway/webhooks.js";
import { TenantStore } from "../tenants/store.js";
import { requirePlatformKey, requireTenantToken } from "./auth.js";
import { publicUrlError, resolvePublicHost } from "./urls.js";

export const tenantIdParam = z.object({
  tenantId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
});

const ensureBody = z.object({
  displayName: z.string().min(1).max(120).optional(),
  sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
  notifyUrl: z.string().url().optional(),
  inboundUrl: z.string().url().optional(),
});

const tenantSummary = z.object({
  tenantId: z.string(),
  sessionId: z.string(),
  status: z.string(),
  desiredState: z.string(),
});

const credentialsBody = z.object({
  scope: z.enum(["ui", "api", "both"]),
});

const credentialsResponse = z.object({
  id: z.string(),
  scope: z.string(),
  token: z.string().describe("Returned once. Store it now; it cannot be recovered."),
});

const actionParam = z.object({
  tenantId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  action: z.enum(["start", "stop", "restart", "logout"]),
});

const errorEnvelope = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    upstream: z.object({ status: z.number(), body: z.unknown() }).optional(),
  }),
});

function deriveSessionId(tenantId: string): string {
  return `t-${tenantId.toLowerCase().replace(/[^a-z0-9_-]/g, "-")}`;
}

export interface TenantRouteDeps {
  config: AppConfig;
  store: TenantStore;
  gateway: GatewayClient;
}

export async function registerTenantRoutes(app: TypedApp, deps: TenantRouteDeps): Promise<void> {
  const { config, store, gateway } = deps;
  const platform = requirePlatformKey(config);
  // Tenant UI buttons and the tenant app share these routes; scope is checked
  // per route where it matters (messages enforce api/both separately).
  const tenantAny = requireTenantToken(store, "ui", "api", "both");

  async function resolveTenant(tenantId: string) {
    const mapping = await store.getTenant(tenantId);
    return mapping;
  }

  // PUT /v1/tenants/:tenantId/session — idempotent ensure (platform).
  app.route({
    method: "PUT",
    url: "/v1/tenants/:tenantId/session",
    preHandler: [platform],
    schema: {
      tags: ["tenants"],
      summary: "Ensure tenant session",
      security: [{ platformKey: [] }],
      params: tenantIdParam,
      body: ensureBody,
      response: { 200: tenantSummary, 400: errorEnvelope, 404: errorEnvelope, 502: errorEnvelope },
    },
    handler: async (request, reply) => {
      const { tenantId } = request.params;
      for (const [label, value] of [["notifyUrl", request.body.notifyUrl], ["inboundUrl", request.body.inboundUrl]] as const) {
        if (value !== undefined) {
          const problem = publicUrlError(value) ?? (await resolvePublicHost(value));
          if (problem) {
            return reply.status(400).send(errorBody("BAD_REQUEST", `Invalid ${label}: ${problem}`));
          }
        }
      }
      const sessionId = request.body.sessionId ?? deriveSessionId(tenantId);
      const mapping = await store.upsertTenant({
        tenantId,
        sessionId,
        displayName: request.body.displayName,
        notifyUrl: request.body.notifyUrl,
        inboundUrl: request.body.inboundUrl,
      });
      try {
        // Pass sessionId explicitly: the gateway generates a random id when it
        // is absent, which would orphan the tenant mapping.
        await gateway.post("/sessions", { name: sessionId, sessionId });
        await store.logEvent(tenantId, "session.created");
      } catch (err) {
        if (!(err instanceof GatewayError) || err.status !== 409) {
          // 409 = already exists upstream; anything else aborts the ensure.
          if (err instanceof GatewayError) {
            return reply
              .status(502)
              .send(errorBody("UPSTREAM_ERROR", "Gateway rejected session creation", { status: err.status, body: err.body }));
          }
          throw err;
        }
      }
      // Always issue the secret so inbound delivery is verifiable, even when no
      // public base is configured to register the gateway webhook (yet).
      const secret = await store.ensureWebhookSecret(tenantId);
      if (config.PROXY_PUBLIC_BASE) {
        try {
          await ensureInboundWebhook(gateway, sessionId, config.PROXY_PUBLIC_BASE, secret);
        } catch (err) {
          await store.logEvent(tenantId, "webhook.ensure_failed", err instanceof Error ? err.message : "unknown");
        }
      }
      try {
        const session = await fetchSession(gateway, sessionId);
        await store.recordStatus(tenantId, session.status);
        return { tenantId, sessionId, status: session.status, desiredState: mapping.desiredState };
      } catch {
        return { tenantId, sessionId, status: mapping.status, desiredState: mapping.desiredState };
      }
    },
  });

  // GET /v1/tenants/:tenantId/status — cached + refreshed status (tenant).
  app.route({
    method: "GET",
    url: "/v1/tenants/:tenantId/status",
    preHandler: [tenantAny],
    schema: {
      tags: ["tenants"],
      summary: "Tenant session status",
      security: [{ tenantToken: [] }],
      params: tenantIdParam,
      response: { 200: tenantSummary, 404: errorEnvelope, 502: errorEnvelope },
    },
    handler: async (request, reply) => {
      const mapping = await resolveTenant(request.params.tenantId);
      if (!mapping) return reply.status(404).send(errorBody("TENANT_UNKNOWN", "No session mapped for this tenant"));
      try {
        const session = await fetchSession(gateway, mapping.sessionId);
        await store.recordStatus(mapping.tenantId, session.status);
        if (session.status === "CONNECTED" && mapping.graceUntil) {
          await store.setGrace(mapping.tenantId, null);
        }
        return { tenantId: mapping.tenantId, sessionId: mapping.sessionId, status: session.status, desiredState: mapping.desiredState };
      } catch (err) {
        if (err instanceof GatewayError) {
          return reply
            .status(502)
            .send(errorBody("UPSTREAM_ERROR", "Gateway status check failed", { status: err.status, body: err.body }));
        }
        throw err;
      }
    },
  });

  // GET /v1/tenants/:tenantId/qr — QR payload for pairing (tenant).
  app.route({
    method: "GET",
    url: "/v1/tenants/:tenantId/qr",
    preHandler: [tenantAny],
    schema: {
      tags: ["tenants"],
      summary: "Pairing QR payload",
      security: [{ tenantToken: [] }],
      params: tenantIdParam,
      response: {
        200: z.object({ status: z.string(), qr: z.string().nullable() }),
        404: errorEnvelope,
        502: errorEnvelope,
      },
    },
    handler: async (request, reply) => {
      const mapping = await resolveTenant(request.params.tenantId);
      if (!mapping) return reply.status(404).send(errorBody("TENANT_UNKNOWN", "No session mapped for this tenant"));
      try {
        const { status, qr } = await fetchQr(gateway, mapping.sessionId);
        return { status, qr };
      } catch (err) {
        if (err instanceof GatewayError) {
          return reply
            .status(502)
            .send(errorBody("UPSTREAM_ERROR", "Gateway QR fetch failed", { status: err.status, body: err.body }));
        }
        throw err;
      }
    },
  });

  // POST /v1/tenants/:tenantId/session/:action (tenant).
  app.route({
    method: "POST",
    url: "/v1/tenants/:tenantId/session/:action",
    preHandler: [tenantAny],
    schema: {
      tags: ["tenants"],
      summary: "Session action (start/stop/restart/logout)",
      security: [{ tenantToken: [] }],
      params: actionParam,
      response: {
        200: z.object({ tenantId: z.string(), sessionId: z.string(), action: z.string(), status: z.string() }),
        404: errorEnvelope,
        502: errorEnvelope,
      },
    },
    handler: async (request, reply) => {
      const { tenantId, action } = request.params;
      const mapping = await resolveTenant(tenantId);
      if (!mapping) return reply.status(404).send(errorBody("TENANT_UNKNOWN", "No session mapped for this tenant"));
      try {
        await performAction(gateway, mapping.sessionId, action);
        if (action === "stop") {
          await store.setDesiredState(tenantId, "PAUSED");
          await store.logEvent(tenantId, "session.paused");
        } else if (action === "start") {
          await store.setDesiredState(tenantId, "ACTIVE");
          await store.logEvent(tenantId, "session.resumed");
        } else if (action === "logout") {
          await store.recordStatus(tenantId, "LOGGED_OUT");
          await store.logEvent(tenantId, "session.logged_out");
        }
        const refreshed = await fetchSession(gateway, mapping.sessionId).catch(() => null);
        const status = refreshed ? refreshed.status : normalizeStatus(undefined);
        if (refreshed) await store.recordStatus(tenantId, refreshed.status);
        return { tenantId, sessionId: mapping.sessionId, action, status };
      } catch (err) {
        if (err instanceof GatewayError) {
          return reply
            .status(502)
            .send(errorBody("UPSTREAM_ERROR", `Gateway action ${action} failed`, { status: err.status, body: err.body }));
        }
        throw err;
      }
    },
  });

  // POST /v1/tenants/:tenantId/session/switch-phone (tenant).
  app.route({
    method: "POST",
    url: "/v1/tenants/:tenantId/session/switch-phone",
    preHandler: [tenantAny],
    schema: {
      tags: ["tenants"],
      summary: "Switch to another phone (logout + start, grace window)",
      security: [{ tenantToken: [] }],
      params: tenantIdParam,
      response: {
        200: z.object({
          tenantId: z.string(),
          sessionId: z.string(),
          status: z.string(),
          qr: z.string().nullable(),
          graceUntil: z.string(),
        }),
        404: errorEnvelope,
        502: errorEnvelope,
      },
    },
    handler: async (request, reply) => {
      const { tenantId } = request.params;
      const mapping = await resolveTenant(tenantId);
      if (!mapping) return reply.status(404).send(errorBody("TENANT_UNKNOWN", "No session mapped for this tenant"));
      const graceUntil = new Date(Date.now() + 10 * 60 * 1000);
      await store.setDesiredState(tenantId, "ACTIVE");
      await store.setGrace(tenantId, graceUntil);
      await store.logEvent(tenantId, "session.switch_started");
      try {
        await performAction(gateway, mapping.sessionId, "logout");
        await performAction(gateway, mapping.sessionId, "start");
        const { status, qr } = await fetchQr(gateway, mapping.sessionId);
        await store.recordStatus(tenantId, status);
        return { tenantId, sessionId: mapping.sessionId, status, qr, graceUntil: graceUntil.toISOString() };
      } catch (err) {
        await store.setGrace(tenantId, null);
        if (err instanceof GatewayError) {
          return reply
            .status(502)
            .send(errorBody("UPSTREAM_ERROR", "Phone switch failed", { status: err.status, body: err.body }));
        }
        throw err;
      }
    },
  });

  // POST /v1/tenants/:tenantId/credentials (platform).
  app.route({
    method: "POST",
    url: "/v1/tenants/:tenantId/credentials",
    preHandler: [platform],
    schema: {
      tags: ["tenants"],
      summary: "Issue a per-tenant bearer token (returned once)",
      security: [{ platformKey: [] }],
      params: tenantIdParam,
      body: credentialsBody,
      response: { 200: credentialsResponse, 404: errorEnvelope },
    },
    handler: async (request, reply) => {
      const mapping = await resolveTenant(request.params.tenantId);
      if (!mapping) return reply.status(404).send(errorBody("TENANT_UNKNOWN", "No session mapped for this tenant"));
      const cred = await store.createCredential(mapping.tenantId, request.body.scope);
      await store.logEvent(mapping.tenantId, "credential.issued", `scope=${cred.scope}`);
      return cred;
    },
  });

  // DELETE /v1/tenants/:tenantId (platform).
  app.route({
    method: "DELETE",
    url: "/v1/tenants/:tenantId",
    preHandler: [platform],
    schema: {
      tags: ["tenants"],
      summary: "Unmap tenant (gateway logout is best-effort)",
      security: [{ platformKey: [] }],
      params: tenantIdParam,
      querystring: z.object({ deleteGatewaySession: z.enum(["true", "false"]).default("false") }),
      response: { 200: z.object({ tenantId: z.string(), unmapped: z.literal(true) }), 404: errorEnvelope },
    },
    handler: async (request, reply) => {
      const mapping = await resolveTenant(request.params.tenantId);
      if (!mapping) return reply.status(404).send(errorBody("TENANT_UNKNOWN", "No session mapped for this tenant"));
      if (request.query.deleteGatewaySession === "true") {
        await performAction(gateway, mapping.sessionId, "logout").catch(() => undefined);
      }
      await store.deleteTenant(mapping.tenantId);
      return { tenantId: mapping.tenantId, unmapped: true as const };
    },
  });
}

import { timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig } from "../config.js";
import { errorBody } from "../errors.js";
import type { TenantStore } from "../tenants/store.js";

export interface AuthedTenant {
  tenantId: string;
  scope: string;
}

declare module "fastify" {
  interface FastifyRequest {
    tenant?: AuthedTenant;
  }
}

function bearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (!header) return null;
  const [scheme, token] = header.split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !token) return null;
  return token;
}

/** Compares secrets without leaking length/prefix via timing. */
function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/** Platform key for admin ops (ensure, credentials, delete). */
export function requirePlatformKey(config: AppConfig) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const token = bearerToken(request);
    if (!token || !safeEqual(token, config.PROXY_API_KEY)) {
      await reply.status(401).send(errorBody("UNAUTHORIZED", "Valid platform bearer token required"));
    }
  };
}

const ALL_SCOPES = new Set(["ui", "api", "both"]);

/**
 * Per-tenant token. The token's tenant must match `:tenantId`, and its scope
 * must cover the route (`both` covers everything).
 */
export function requireTenantToken(store: TenantStore, ...allowed: string[]) {
  const allowedSet = new Set(allowed.length > 0 ? allowed : [...ALL_SCOPES]);
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const token = bearerToken(request);
    if (!token) {
      await reply.status(401).send(errorBody("UNAUTHORIZED", "Valid tenant bearer token required"));
      return;
    }
    const cred = await store.verifyToken(token);
    const params = request.params as { tenantId?: string };
    if (!cred || (params.tenantId && cred.tenantId !== params.tenantId)) {
      await reply.status(403).send(errorBody("FORBIDDEN", "Token does not grant access to this tenant"));
      return;
    }
    if (cred.scope !== "both" && !allowedSet.has(cred.scope)) {
      await reply.status(403).send(errorBody("FORBIDDEN", "Token scope does not cover this route"));
      return;
    }
    request.tenant = { tenantId: cred.tenantId, scope: cred.scope };
  };
}

import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { buildApp } from "../src/proxy/app.js";

function testConfig() {
  return loadConfig({
    PORT: "18080",
    GATEWAY_BASE_URL: "http://127.0.0.1:9/api",
    GATEWAY_API_KEY: "wag_test",
    PROXY_API_KEY: "proxy_test",
  } as NodeJS.ProcessEnv);
}

describe("proxy smoke", () => {
  it("answers liveness", async () => {
    const { app } = await buildApp({ config: testConfig(), logger: false });
    try {
      const res = await app.inject({ method: "GET", url: "/v1/health" });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: "ok" });
    } finally {
      await app.close();
    }
  });

  it("serves a valid OpenAPI document describing the façade", async () => {
    const { app } = await buildApp({ config: testConfig(), logger: false });
    try {
      const res = await app.inject({ method: "GET", url: "/docs/json" });
      expect(res.statusCode).toBe(200);
      const spec = res.json() as { openapi: string; paths: Record<string, unknown> };
      expect(spec.openapi).toMatch(/^3\./);
      for (const path of [
        "/v1/health",
        "/v1/tenants/{tenantId}/session",
        "/v1/tenants/{tenantId}/status",
        "/v1/tenants/{tenantId}/messages/{jid}/send",
        "/v1/inbound/gateway",
      ]) {
        expect(spec.paths[path], path).toBeDefined();
      }
    } finally {
      await app.close();
    }
  });

  it("answers unknown routes with the stable error envelope", async () => {
    const { app } = await buildApp({ config: testConfig(), logger: false });
    try {
      const res = await app.inject({ method: "GET", url: "/v1/unknown" });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: { code: "NOT_FOUND", message: "Route not found" } });
    } finally {
      await app.close();
    }
  });
});

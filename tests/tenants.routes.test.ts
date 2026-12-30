import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { GatewayClient } from "../src/gateway/client.js";
import { buildApp } from "../src/proxy/app.js";
import { TenantStore } from "../src/tenants/store.js";
import { createTestDb } from "./db.js";
import { startStubGateway } from "./gateway.client.test.js";

function testConfig(gatewayBaseUrl: string) {
  return loadConfig({
    PORT: "18081",
    GATEWAY_BASE_URL: gatewayBaseUrl,
    GATEWAY_API_KEY: "wag_test",
    PROXY_API_KEY: "proxy_test",
    PROXY_PUBLIC_BASE: "https://proxy.example.com",
  } as unknown as NodeJS.ProcessEnv);
}

describe("tenant routes", () => {
  let db: PrismaClient;
  let stub: Awaited<ReturnType<typeof startStubGateway>>;
  let app: Awaited<ReturnType<typeof buildApp>>["app"];
  let store: TenantStore;

  beforeAll(async () => {
    db = createTestDb();
    store = new TenantStore(db);
    stub = await startStubGateway([
      { method: "POST", path: "/api/sessions", status: 201, body: { status: true } },
      { method: "GET", path: "/api/webhooks/t-acme", status: 200, body: [] },
      { method: "POST", path: "/api/webhooks/t-acme", status: 201, body: { status: true } },
      {
        method: "GET",
        path: "/api/sessions/t-acme",
        status: 200,
        body: { data: { sessionId: "t-acme", status: "Connected" } },
      },
      {
        method: "GET",
        path: "/api/sessions/t-acme/qr",
        status: 200,
        body: { data: { status: "Disconnected", qr: "QR-PAYLOAD" } },
      },
      { method: "POST", path: "/api/sessions/t-acme/stop", status: 200, body: { status: true } },
      { method: "POST", path: "/api/sessions/t-acme/start", status: 200, body: { status: true } },
      { method: "POST", path: "/api/sessions/t-acme/restart", status: 200, body: { status: true } },
      { method: "POST", path: "/api/sessions/t-acme/logout", status: 200, body: { status: true } },
    ]);
    const built = await buildApp({
      config: testConfig(`${stub.baseUrl}/api`),
      logger: false,
      db,
      gateway: new GatewayClient({ baseUrl: `${stub.baseUrl}/api`, apiKey: "wag_test" }),
    });
    app = built.app;
  });

  afterAll(async () => {
    await app.close();
    stub.server.close();
    await db.$disconnect();
  });

  const platform = { authorization: "Bearer proxy_test" };

  it("rejects platform routes without the platform key", async () => {
    const res = await app.inject({ method: "PUT", url: "/v1/tenants/acme/session", payload: {} });
    expect(res.statusCode).toBe(401);
  });

  it("ensures a session and returns normalized status", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/v1/tenants/acme/session",
      headers: platform,
      payload: { displayName: "Acme", inboundUrl: "https://tenant.example.com/in" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      tenantId: "acme",
      sessionId: "t-acme",
      status: "CONNECTED",
      desiredState: "ACTIVE",
    });
    expect(stub.seen.requests).toContain("POST /api/sessions");
    expect(stub.seen.requests).toContain("POST /api/webhooks/t-acme");
    // The gateway mints a random id unless asked for ours; the create body
    // must pin the deterministic session id the mapping points at.
    const created = stub.seen.bodies[stub.seen.requests.indexOf("POST /api/sessions")];
    expect(JSON.parse(created)).toMatchObject({ name: "t-acme", sessionId: "t-acme" });
  });

  it("issues a credential and serves status with the tenant token", async () => {
    const issued = await app.inject({
      method: "POST",
      url: "/v1/tenants/acme/credentials",
      headers: platform,
      payload: { scope: "both" },
    });
    expect(issued.statusCode).toBe(200);
    const { token } = issued.json() as { token: string };
    const status = await app.inject({
      method: "GET",
      url: "/v1/tenants/acme/status",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({ tenantId: "acme", sessionId: "t-acme", desiredState: "ACTIVE" });
  });

  it("serves the QR payload with a ui-scoped token", async () => {
    const issued = await app.inject({
      method: "POST",
      url: "/v1/tenants/acme/credentials",
      headers: platform,
      payload: { scope: "ui" },
    });
    const { token } = issued.json() as { token: string };
    const res = await app.inject({
      method: "GET",
      url: "/v1/tenants/acme/qr",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "DISCONNECTED", qr: "QR-PAYLOAD" });
  });

  it("rejects cross-tenant access and wrong scopes", async () => {
    const issued = await app.inject({
      method: "POST",
      url: "/v1/tenants/acme/credentials",
      headers: platform,
      payload: { scope: "ui" },
    });
    const { token } = issued.json() as { token: string };
    const cross = await app.inject({
      method: "GET",
      url: "/v1/tenants/other/status",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(cross.statusCode).toBe(403);
    const send = await app.inject({
      method: "POST",
      url: "/v1/tenants/acme/messages/1@s.whatsapp.net/send",
      headers: { authorization: `Bearer ${token}` },
      payload: { message: { text: "hi" } },
    });
    expect(send.statusCode).toBe(403);
  });

  it("stop records PAUSED intent; switch-phone opens grace", async () => {
    const issued = await app.inject({
      method: "POST",
      url: "/v1/tenants/acme/credentials",
      headers: platform,
      payload: { scope: "both" },
    });
    const { token } = issued.json() as { token: string };
    const headers = { authorization: `Bearer ${token}` };
    const stopped = await app.inject({ method: "POST", url: "/v1/tenants/acme/session/stop", headers });
    expect(stopped.statusCode).toBe(200);
    expect(await store.getTenant("acme").then((m) => m?.desiredState)).toBe("PAUSED");
    const switched = await app.inject({ method: "POST", url: "/v1/tenants/acme/session/switch-phone", headers });
    expect(switched.statusCode).toBe(200);
    expect(switched.json()).toMatchObject({ status: "DISCONNECTED" });
    const mapping = await store.getTenant("acme");
    expect(mapping?.graceUntil).not.toBeNull();
  });

  it("deletes the tenant mapping", async () => {
    const res = await app.inject({ method: "DELETE", url: "/v1/tenants/acme", headers: platform });
    expect(res.statusCode).toBe(200);
    expect(await store.getTenant("acme")).toBeNull();
  });

  it("rejects private callback URLs", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/v1/tenants/ssrf/session",
      headers: platform,
      payload: { inboundUrl: "http://169.254.169.254/latest" },
    });
    expect(res.statusCode).toBe(400);
    expect(await store.getTenant("ssrf")).toBeNull();
  });

  it("keeps the gateway session by default, logs out only with the flag", async () => {
    const logoutCount = () => stub.seen.requests.filter((r) => r.endsWith("/logout")).length;
    const putBeta = await app.inject({ method: "PUT", url: "/v1/tenants/beta/session", headers: platform, payload: {} });
    expect(putBeta.statusCode).toBe(200);
    const before = logoutCount();
    await app.inject({ method: "DELETE", url: "/v1/tenants/beta", headers: platform });
    expect(logoutCount()).toBe(before);
    await app.inject({ method: "PUT", url: "/v1/tenants/gamma/session", headers: platform, payload: {} });
    await app.inject({ method: "DELETE", url: "/v1/tenants/gamma?deleteGatewaySession=true", headers: platform });
    expect(logoutCount()).toBeGreaterThan(before);
  });
});

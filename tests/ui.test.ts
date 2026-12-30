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
    PORT: "18085",
    GATEWAY_BASE_URL: gatewayBaseUrl,
    GATEWAY_API_KEY: "wag_test",
    PROXY_API_KEY: "proxy_test",
  } as unknown as NodeJS.ProcessEnv);
}

describe("tenant UI", () => {
  let db: PrismaClient;
  let stub: Awaited<ReturnType<typeof startStubGateway>>;
  let app: Awaited<ReturnType<typeof buildApp>>["app"];
  let token = "";

  beforeAll(async () => {
    db = createTestDb();
    const store = new TenantStore(db);
    await store.upsertTenant({ tenantId: "acme", sessionId: "t-acme", displayName: "Acme" });
    token = (await store.createCredential("acme", "ui")).token;
    stub = await startStubGateway([
      {
        method: "GET",
        path: "/api/sessions/t-acme/qr",
        status: 200,
        body: { data: { status: "Disconnected", qr: "QR-PAYLOAD" } },
      },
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

  it("serves the pairing page with a UI token", async () => {
    const res = await app.inject({ method: "GET", url: `/ui/tenants/acme?token=${token}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.body).toContain("Acme");
  });

  it("rejects the page without a token", async () => {
    const res = await app.inject({ method: "GET", url: "/ui/tenants/acme" });
    expect(res.statusCode).toBe(400);
  });

  it("serves the QR as PNG", async () => {
    const res = await app.inject({ method: "GET", url: `/ui/tenants/acme/qr.png?token=${token}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/png");
    expect(res.rawPayload.length).toBeGreaterThan(100);
  });
});

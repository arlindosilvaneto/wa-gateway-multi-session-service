import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { GatewayClient } from "../src/gateway/client.js";
import { buildApp } from "../src/proxy/app.js";
import { TenantStore } from "../src/tenants/store.js";
import { createTestDb } from "./db.js";
import { startStubGateway } from "./gateway.client.test.js";

function testConfig(gatewayBaseUrl: string, extra?: Record<string, string>) {
  return loadConfig({
    PORT: "18083",
    GATEWAY_BASE_URL: gatewayBaseUrl,
    GATEWAY_API_KEY: "wag_test",
    PROXY_API_KEY: "proxy_test",
    ...extra,
  } as unknown as NodeJS.ProcessEnv);
}

describe("media routes", () => {
  let db: PrismaClient;
  let stub: Awaited<ReturnType<typeof startStubGateway>>;
  let app: Awaited<ReturnType<typeof buildApp>>["app"];
  let token = "";

  beforeAll(async () => {
    db = createTestDb();
    const store = new TenantStore(db);
    await store.upsertTenant({ tenantId: "acme", sessionId: "t-acme" });
    token = (await store.createCredential("acme", "api")).token;
    stub = await startStubGateway([
      {
        method: "POST",
        path: "/api/messages/t-acme/1%40s.whatsapp.net/media",
        status: 200,
        body: { status: true, id: "media-1" },
      },
      { method: "GET", path: "/api/messages/t-acme/download/m1/media", status: 200, body: null, binary: true },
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

  it("forwards multipart media to the gateway", async () => {
    const boundary = "----testboundary";
    const body =
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="pic.jpg"\r\nContent-Type: image/jpeg\r\n\r\nBINARYDATA\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="type"\r\n\r\nimage\r\n` +
      `--${boundary}--\r\n`;
    const res = await app.inject({
      method: "POST",
      url: "/v1/tenants/acme/messages/1@s.whatsapp.net/media",
      headers: { authorization: `Bearer ${token}`, "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: "media-1" });
  });

  it("rejects media downloads over the cap", async () => {
    const capped = await buildApp({
      config: testConfig(`${stub.baseUrl}/api`, { MEDIA_MAX_BYTES: "2" }),
      logger: false,
      db,
      gateway: new GatewayClient({ baseUrl: `${stub.baseUrl}/api`, apiKey: "wag_test" }),
    });
    try {
      const res = await capped.app.inject({
        method: "GET",
        url: "/v1/tenants/acme/media/m1",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(502);
    } finally {
      await capped.app.close();
    }
  });

  it("streams gateway media bytes to the tenant", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/v1/tenants/acme/media/m1",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/jpeg");
    expect(res.rawPayload.length).toBeGreaterThan(0);
  });
});

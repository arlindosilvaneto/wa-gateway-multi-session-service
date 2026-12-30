import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { GatewayClient } from "../src/gateway/client.js";
import { RecipientUnreachableError, resolveRecipientJid } from "../src/gateway/recipients.js";
import { buildApp } from "../src/proxy/app.js";
import { TenantStore } from "../src/tenants/store.js";
import { createTestDb } from "./db.js";
import { startStubGateway } from "./gateway.client.test.js";

function testConfig(gatewayBaseUrl: string) {
  return loadConfig({
    PORT: "18084",
    GATEWAY_BASE_URL: gatewayBaseUrl,
    GATEWAY_API_KEY: "wag_test",
    PROXY_API_KEY: "proxy_test",
  } as unknown as NodeJS.ProcessEnv);
}

function checkResult(results: Array<{ number: string; exists: boolean; jid: string }>) {
  return { status: true, data: { results } };
}

describe("resolveRecipientJid", () => {
  let stub: Awaited<ReturnType<typeof startStubGateway>>;
  let gateway: GatewayClient;

  beforeAll(async () => {
    stub = await startStubGateway([
      {
        method: "POST",
        path: "/api/chat/t-acme/check",
        status: 200,
        body: (raw: string) => {
          const numbers = (JSON.parse(raw) as { numbers: string[] }).numbers;
          return checkResult(
            numbers.map((number) => {
              if (number === "5531971616915") return { number, exists: true, jid: "553171616915@s.whatsapp.net" };
              if (number === "553111111111") return { number, exists: true, jid: "553111111111@s.whatsapp.net" };
              return { number, exists: false, jid: `${number}@s.whatsapp.net` };
            }),
          );
        },
      },
    ]);
    gateway = new GatewayClient({ baseUrl: `${stub.baseUrl}/api`, apiKey: "wag_test" });
  });

  afterAll(() => {
    stub.server.close();
  });

  it("uses the gateway-normalized jid when the BR number with 9 exists", async () => {
    const resolved = await resolveRecipientJid(gateway, "t-acme", "5531971616915");
    expect(resolved).toEqual({ jid: "553171616915@s.whatsapp.net", verified: true });
  });

  it("accepts the 9-form already suffixed", async () => {
    const resolved = await resolveRecipientJid(gateway, "t-acme", "5531971616915@s.whatsapp.net");
    expect(resolved.jid).toBe("553171616915@s.whatsapp.net");
  });

  it("falls back to the stripped number when the 9-form is unreachable", async () => {
    const resolved = await resolveRecipientJid(gateway, "t-acme", "5531911111111");
    expect(resolved).toEqual({ jid: "553111111111@s.whatsapp.net", verified: true });
  });

  it("throws when neither the 9-form nor the stripped form exists", async () => {
    await expect(resolveRecipientJid(gateway, "t-acme", "5531990000000")).rejects.toBeInstanceOf(
      RecipientUnreachableError,
    );
  });

  it("passes non-BR numbers through without calling check", async () => {
    const before = stub.seen.requests.length;
    const resolved = await resolveRecipientJid(gateway, "t-acme", "15551234567");
    expect(resolved).toEqual({ jid: "15551234567@s.whatsapp.net", verified: false });
    expect(stub.seen.requests.length).toBe(before);
  });

  it("leaves group jids alone", async () => {
    const before = stub.seen.requests.length;
    const resolved = await resolveRecipientJid(gateway, "t-acme", "120363012345678@g.us");
    expect(resolved).toEqual({ jid: "120363012345678@g.us", verified: false });
    expect(stub.seen.requests.length).toBe(before);
  });
});

describe("send with recipient validation", () => {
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
        path: "/api/chat/t-acme/check",
        status: 200,
        body: (raw: string) => {
          const numbers = (JSON.parse(raw) as { numbers: string[] }).numbers;
          return checkResult(
            numbers.map((number) =>
              number === "553171616915" || number === "5531971616915"
                ? { number, exists: true, jid: "553171616915@s.whatsapp.net" }
                : { number, exists: false, jid: `${number}@s.whatsapp.net` },
            ),
          );
        },
      },
      {
        method: "POST",
        path: "/api/messages/t-acme/553171616915%40s.whatsapp.net/send",
        status: 200,
        body: { status: true, id: "msg-1" },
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

  it("sends to the normalized jid instead of the unreachable 9-form", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/tenants/acme/messages/5531971616915/send",
      headers: { authorization: `Bearer ${token}` },
      payload: { message: { text: "hi" } },
    });
    expect(res.statusCode).toBe(200);
    expect(stub.seen.requests).toContain("POST /api/messages/t-acme/553171616915%40s.whatsapp.net/send");
    expect(stub.seen.requests).not.toContain("POST /api/messages/t-acme/5531971616915%40s.whatsapp.net/send");
  });

  it("rejects recipients that do not exist in either form", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/tenants/acme/messages/5531990000000/send",
      headers: { authorization: `Bearer ${token}` },
      payload: { message: { text: "hi" } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: "RECIPIENT_UNREACHABLE" } });
  });
});

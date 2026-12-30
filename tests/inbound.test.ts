import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { PrismaClient } from "@prisma/client";
import { afterEach, afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { buildApp } from "../src/proxy/app.js";
import { TenantStore } from "../src/tenants/store.js";
import { createTestDb } from "./db.js";

function testConfig(gatewayBaseUrl: string) {
  return loadConfig({
    PORT: "18082",
    GATEWAY_BASE_URL: gatewayBaseUrl,
    GATEWAY_API_KEY: "wag_test",
    PROXY_API_KEY: "proxy_test",
    ALLOW_PRIVATE_CALLBACKS: "true",
  } as unknown as NodeJS.ProcessEnv);
}

describe("inbound relay", () => {
  let db: PrismaClient;
  let app: Awaited<ReturnType<typeof buildApp>>["app"];
  let consumer: Server;
  let consumerBase = "";
  let landedHits = 0;
  const received: Array<{ headers: Record<string, string | string[] | undefined>; body: unknown }> = [];

  beforeAll(async () => {
    db = createTestDb();
    const store = new TenantStore(db);
    consumer = createServer((req, res) => {
      if (req.url?.startsWith("/to-landed")) {
        res.writeHead(302, { location: "/landed" });
        res.end();
        return;
      }
      if (req.url?.startsWith("/landed")) {
        landedHits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      let raw = "";
      req.on("data", (c) => {
        raw += c;
      });
      req.on("end", () => {
        received.push({ headers: req.headers, body: JSON.parse(raw) });
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => {
      consumer.listen(0, "127.0.0.1", () => resolve());
    });
    const address = consumer.address();
    const port = typeof address === "object" && address ? address.port : 0;
    consumerBase = `http://127.0.0.1:${port}`;
    await store.upsertTenant({ tenantId: "acme", sessionId: "t-acme", inboundUrl: `${consumerBase}/in` });
    await store.ensureWebhookSecret("acme");
    const built = await buildApp({ config: testConfig("http://127.0.0.1:9/api"), logger: false, db });
    app = built.app;
  });

  afterAll(async () => {
    await app.close();
    consumer.close();
    await db.$disconnect();
  });

  const postEvent = async (obj: Record<string, unknown>, secret?: string) => {
    const raw = JSON.stringify(obj);
    const headers: Record<string, string> = { "content-type": "application/json" };
    const mapping = await db.tenantSession.findUniqueOrThrow({ where: { tenantId: "acme" } });
    const key = secret ?? mapping.webhookSecret ?? "";
    headers["x-webhook-signature"] = `sha256=${createHmac("sha256", key).update(raw, "utf8").digest("hex")}`;
    return app.inject({ method: "POST", url: "/v1/inbound/gateway", headers, payload: raw });
  };

  afterEach(async () => {
    received.length = 0;
  });

  it("forwards signed gateway events to the tenant consumer", async () => {
    const res = await postEvent({ sessionId: "t-acme", event: "message.received", timestamp: "t", data: { id: "m1" } });
    expect(res.statusCode).toBe(202);
    await new Promise((r) => setTimeout(r, 300));
    expect(received).toHaveLength(1);
    expect(received[0]?.headers["x-tenant-id"]).toBe("acme");
    expect(received[0]?.body).toMatchObject({ tenantId: "acme", event: "message.received" });
  });

  it("rejects missing or wrong signatures", async () => {
    const noSig = await app.inject({
      method: "POST",
      url: "/v1/inbound/gateway",
      payload: { sessionId: "t-acme", event: "message.received", timestamp: "t", data: {} },
    });
    expect(noSig.statusCode).toBe(403);
    const wrong = await postEvent({ sessionId: "t-acme", event: "message.received", timestamp: "t", data: {} }, "wrong");
    expect(wrong.statusCode).toBe(403);
    await new Promise((r) => setTimeout(r, 200));
    expect(received).toHaveLength(0);
  });

  it("acks unknown sessions without forwarding", async () => {
    const before = received.length;
    const res = await app.inject({
      method: "POST",
      url: "/v1/inbound/gateway",
      payload: { sessionId: "t-ghost", event: "message.received" },
    });
    expect(res.statusCode).toBe(202);
    await new Promise((r) => setTimeout(r, 200));
    expect(received).toHaveLength(before);
  });

  it("rejects unsigned delivery for legacy tenants without a secret", async () => {
    const store = new TenantStore(db);
    await store.upsertTenant({ tenantId: "legacy", sessionId: "t-legacy", inboundUrl: `${consumerBase}/in` });
    const mapping = await db.tenantSession.findUniqueOrThrow({ where: { tenantId: "legacy" } });
    expect(mapping.webhookSecret).toBeNull();
    const raw = JSON.stringify({ sessionId: "t-legacy", event: "message.received", timestamp: "t", data: {} });
    const res = await app.inject({
      method: "POST",
      url: "/v1/inbound/gateway",
      headers: { "content-type": "application/json" },
      payload: raw,
    });
    expect(res.statusCode).toBe(403);
    await new Promise((r) => setTimeout(r, 200));
    expect(received).toHaveLength(0);
  });

  it("does not follow redirects to the consumer", async () => {
    const store = new TenantStore(db);
    await store.upsertTenant({ tenantId: "redir", sessionId: "t-redir", inboundUrl: `${consumerBase}/to-landed` });
    await store.ensureWebhookSecret("redir");
    const mapping = await db.tenantSession.findUniqueOrThrow({ where: { tenantId: "redir" } });
    const raw = JSON.stringify({ sessionId: "t-redir", event: "message.received", timestamp: "t", data: {} });
    const sig = `sha256=${createHmac("sha256", mapping.webhookSecret ?? "").update(raw, "utf8").digest("hex")}`;
    const res = await app.inject({
      method: "POST",
      url: "/v1/inbound/gateway",
      headers: { "content-type": "application/json", "x-webhook-signature": sig },
      payload: raw,
    });
    expect(res.statusCode).toBe(202);
    await new Promise((r) => setTimeout(r, 500));
    expect(landedHits).toBe(0);
    const failed = await db.sessionEvent.findFirst({ where: { tenantId: "redir", kind: "inbound.attempt_failed" } });
    expect(failed).not.toBeNull();
  });

  it("rejects delivery for tenants without a secret even with no inboundUrl", async () => {
    const store = new TenantStore(db);
    await store.upsertTenant({ tenantId: "quiet", sessionId: "t-quiet" });
    const raw = JSON.stringify({ sessionId: "t-quiet", event: "message.received", timestamp: "t", data: {} });
    const before = received.length;
    const res = await app.inject({
      method: "POST",
      url: "/v1/inbound/gateway",
      headers: { "content-type": "application/json" },
      payload: raw,
    });
    expect(res.statusCode).toBe(403);
    await new Promise((r) => setTimeout(r, 200));
    expect(received).toHaveLength(before);
    const events = await db.sessionEvent.findMany({ where: { tenantId: "quiet" } });
    expect(events.some((e) => e.kind === "inbound.rejected")).toBe(true);
  });

  it("drops signed events when no inboundUrl is configured", async () => {
    const store = new TenantStore(db);
    await store.upsertTenant({ tenantId: "silent", sessionId: "t-silent" });
    await store.ensureWebhookSecret("silent");
    const mapping = await db.tenantSession.findUniqueOrThrow({ where: { tenantId: "silent" } });
    const raw = JSON.stringify({ sessionId: "t-silent", event: "message.received", timestamp: "t", data: {} });
    const sig = `sha256=${createHmac("sha256", mapping.webhookSecret ?? "").update(raw, "utf8").digest("hex")}`;
    const before = received.length;
    const res = await app.inject({
      method: "POST",
      url: "/v1/inbound/gateway",
      headers: { "content-type": "application/json", "x-webhook-signature": sig },
      payload: raw,
    });
    expect(res.statusCode).toBe(202);
    await new Promise((r) => setTimeout(r, 200));
    expect(received).toHaveLength(before);
    const events = await db.sessionEvent.findMany({ where: { tenantId: "silent" } });
    expect(events.some((e) => e.kind === "inbound.dropped")).toBe(true);
  });
});

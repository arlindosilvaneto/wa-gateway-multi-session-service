import { createServer, type Server } from "node:http";
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { GatewayClient } from "../src/gateway/client.js";
import { TenantStore } from "../src/tenants/store.js";
import { nextRetryDelayMs, SessionWatcher } from "../src/watcher/loop.js";
import { createTestDb } from "./db.js";
import { startStubGateway } from "./gateway.client.test.js";

function testConfig(gatewayBaseUrl: string) {
  return loadConfig({
    PORT: "18084",
    GATEWAY_BASE_URL: gatewayBaseUrl,
    GATEWAY_API_KEY: "wag_test",
    PROXY_API_KEY: "proxy_test",
    ALLOW_PRIVATE_CALLBACKS: "true",
  } as unknown as NodeJS.ProcessEnv);
}

describe("watcher", () => {
  it("backs off exponentially with a cap", () => {
    expect(nextRetryDelayMs(1)).toBe(60_000);
    expect(nextRetryDelayMs(0)).toBe(30_000);
    expect(nextRetryDelayMs(99)).toBe(600_000);
  });

  describe("poll loop", () => {
    let db: PrismaClient;
    let stub: Awaited<ReturnType<typeof startStubGateway>>;
    let store: TenantStore;
    let notify: Server;
    const notifications: unknown[] = [];
    let now = 1_000_000;

    beforeAll(async () => {
      db = createTestDb();
      store = new TenantStore(db);
      await store.upsertTenant({ tenantId: "down", sessionId: "t-down", notifyUrl: "http://127.0.0.1:9/hook" });
      await store.upsertTenant({ tenantId: "paused", sessionId: "t-paused" });
      await store.setDesiredState("paused", "PAUSED");
      await store.upsertTenant({ tenantId: "switching", sessionId: "t-switching" });
      await store.setGrace("switching", new Date(now + 100_000_000));
      stub = await startStubGateway([
        {
          method: "GET",
          path: "/api/sessions",
          status: 200,
          body: [
            { sessionId: "t-down", status: "Disconnected" },
            { sessionId: "t-paused", status: "Disconnected" },
            { sessionId: "t-switching", status: "Disconnected" },
          ],
        },
        { method: "POST", path: "/api/sessions/t-down/restart", status: 200, body: { status: true } },
        { method: "POST", path: "/api/sessions/t-paused/restart", status: 200, body: { status: true } },
        { method: "POST", path: "/api/sessions/t-switching/restart", status: 200, body: { status: true } },
      ]);
      notify = createServer((req, res) => {
        req.resume();
        req.on("end", () => {
          notifications.push(req.url);
          res.writeHead(200, { "content-type": "application/json" });
          res.end("{}");
        });
      });
      await new Promise<void>((resolve) => {
        notify.listen(0, "127.0.0.1", () => resolve());
      });
      const address = notify.address();
      const port = typeof address === "object" && address ? address.port : 0;
      await store.upsertTenant({
        tenantId: "down",
        sessionId: "t-down",
        notifyUrl: `http://127.0.0.1:${port}/hook`,
      });
    });

    afterAll(async () => {
      stub.server.close();
      notify.close();
      await db.$disconnect();
    });

    it("restarts down sessions but skips paused and in-grace tenants", async () => {
      const watcher = new SessionWatcher({
        config: testConfig(`${stub.baseUrl}/api`),
        store,
        gateway: new GatewayClient({ baseUrl: `${stub.baseUrl}/api`, apiKey: "wag_test" }),
        now: () => now,
      });
      await watcher.pollOnce();
      const restarts = stub.seen.requests.filter((r) => r.endsWith("/restart"));
      expect(restarts).toEqual(["POST /api/sessions/t-down/restart"]);
      expect(await store.getTenant("paused").then((m) => m?.status)).toBe("DISCONNECTED");
    });

    it("marks NEEDS_ATTENTION and notifies after exhausting retries", async () => {
      stub.seen.requests.length = 0;
      const watcher = new SessionWatcher({
        config: testConfig(`${stub.baseUrl}/api`),
        store,
        gateway: new GatewayClient({ baseUrl: `${stub.baseUrl}/api`, apiKey: "wag_test" }),
        now: () => now,
      });
      for (let i = 0; i < 6; i += 1) {
        now += 610_000;
        await watcher.pollOnce();
      }
      const restarts = stub.seen.requests.filter((r) => r === "POST /api/sessions/t-down/restart");
      expect(restarts).toHaveLength(5);
      await new Promise((r) => setTimeout(r, 300));
      expect(await store.getTenant("down").then((m) => m?.status)).toBe("NEEDS_ATTENTION");
      expect(notifications.length).toBeGreaterThan(0);
      const restartsAfter = stub.seen.requests.filter((r) => r === "POST /api/sessions/t-down/restart").length;
      const notifiesAfter = notifications.length;
      now += 610_000;
      await watcher.pollOnce();
      expect(await store.getTenant("down").then((m) => m?.status)).toBe("NEEDS_ATTENTION");
      expect(stub.seen.requests.filter((r) => r === "POST /api/sessions/t-down/restart")).toHaveLength(restartsAfter);
      expect(notifications).toHaveLength(notifiesAfter);
    });
  });
});

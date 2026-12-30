import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GatewayClient } from "../src/gateway/client.js";
import { GatewayError } from "../src/errors.js";

export interface StubRoute {
  method: string;
  path: string;
  status: number;
  body: unknown | ((requestBody: string) => unknown);
  binary?: boolean;
}

/** Minimal in-process stub of the WA-AKG gateway HTTP surface. */
export function startStubGateway(routes: StubRoute[] = []): Promise<{
  server: Server;
  baseUrl: string;
  seen: { apiKey: string | null; requests: string[]; bodies: string[] };
}> {
  const seen = { apiKey: null as string | null, requests: [] as string[], bodies: [] as string[] };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    seen.apiKey = (req.headers["x-api-key"] as string) ?? null;
    seen.requests.push(`${req.method} ${req.url}`);
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk as Buffer));
    // 'end' fires for every request (including bodyless GETs), so the
    // route matching below runs exactly once per request.
    req.on("end", () => {
      seen.bodies.push(Buffer.concat(chunks).toString("utf8"));
      const route = routes.find((r) => r.method === req.method && r.path === req.url);
      if (!route) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      if (route.binary) {
        res.writeHead(route.status, { "content-type": "image/jpeg" });
        res.end(Buffer.from([0xff, 0xd8, 0xff]));
        return;
      }
      const payload =
        typeof route.body === "function"
          ? (route.body as (requestBody: string) => unknown)(seen.bodies[seen.bodies.length - 1])
          : route.body;
      res.writeHead(route.status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}`, seen });
    });
  });
}

describe("GatewayClient", () => {
  let stub!: { server: Server; baseUrl: string; seen: { apiKey: string | null } };

  beforeAll(async () => {
    stub = await startStubGateway([
      { method: "GET", path: "/api/sessions/abc", status: 200, body: { status: true, data: { status: "CONNECTED" } } },
      { method: "GET", path: "/api/sessions/missing", status: 404, body: { status: false, message: "not found" } },
    ]);
  });

  afterAll(() => {
    stub.server.close();
  });

  it("sends the gateway API key and parses JSON", async () => {
    const client = new GatewayClient({ baseUrl: `${stub.baseUrl}/api`, apiKey: "wag_test" });
    const data = await client.get<{ status: boolean; data: { status: string } }>("/sessions/abc");
    expect(data.data.status).toBe("CONNECTED");
    expect(stub.seen.apiKey).toBe("wag_test");
  });

  it("maps gateway failures to GatewayError with status and body", async () => {
    const client = new GatewayClient({ baseUrl: `${stub.baseUrl}/api`, apiKey: "wag_test" });
    const err = await client.get("/sessions/missing").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayError);
    expect((err as GatewayError).status).toBe(404);
  });
});

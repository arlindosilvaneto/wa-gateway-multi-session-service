import { GatewayClient } from "./client.js";

export const PROXY_WEBHOOK_NAME = "proxy-inbound";
export const INBOUND_EVENTS = ["message.received", "message.edited", "message.deleted"];

/**
 * Ensures the gateway forwards message events for this session to our
 * inbound endpoint. Idempotent: skips creation when a matching webhook
 * already exists.
 */
export async function ensureInboundWebhook(
  client: GatewayClient,
  sessionId: string,
  publicBase: string,
  secret: string,
): Promise<{ created: boolean }> {
  const url = `${publicBase.replace(/\/+$/, "")}/v1/inbound/gateway`;
  const existing = await client.get<unknown>(`/webhooks/${encodeURIComponent(sessionId)}`);
  const arr = Array.isArray(existing) ? existing : ((existing as Record<string, unknown>)["data"] as unknown);
  if (Array.isArray(arr)) {
    const match = arr.some((item) => {
      const obj = (item ?? {}) as Record<string, unknown>;
      return obj["url"] === url || obj["name"] === PROXY_WEBHOOK_NAME;
    });
    if (match) return { created: false };
  }
  await client.post(`/webhooks/${encodeURIComponent(sessionId)}`, {
    name: PROXY_WEBHOOK_NAME,
    url,
    secret,
    events: INBOUND_EVENTS,
  });
  return { created: true };
}

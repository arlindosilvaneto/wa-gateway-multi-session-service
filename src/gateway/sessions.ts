import { GatewayClient } from "./client.js";

export type NormalizedStatus =
  | "CONNECTED"
  | "CONNECTING"
  | "DISCONNECTED"
  | "ZOMBIE"
  | "STOPPED"
  | "LOGGED_OUT"
  | "UNKNOWN";

const TRANSITIONAL = new Set(["CONNECTING", "SCAN_QR", "STARTING", "PAIRING"]);

/** Gateway statuses arrive capitalized ("Connected"); we normalize to upper. */
export function normalizeStatus(raw: unknown): NormalizedStatus {
  const upper = String(raw ?? "UNKNOWN").toUpperCase();
  if (upper === "CONNECTED") return "CONNECTED";
  if (TRANSITIONAL.has(upper)) return "CONNECTING";
  if (upper === "DISCONNECTED") return "DISCONNECTED";
  if (upper === "ZOMBIE") return "ZOMBIE";
  if (upper === "STOPPED") return "STOPPED";
  if (upper === "LOGGED_OUT" || upper === "LOGGEDOUT") return "LOGGED_OUT";
  return "UNKNOWN";
}

/** Up when the socket is live; transitional states are left alone to settle. */
export function isUp(status: NormalizedStatus): boolean {
  return status === "CONNECTED";
}

export function isTransitional(status: NormalizedStatus): boolean {
  return status === "CONNECTING";
}

export interface GatewaySession {
  sessionId: string;
  status: NormalizedStatus;
  raw: unknown;
}

function pickSession(payload: unknown): { sessionId: string | undefined; status: unknown } {
  const obj = (payload ?? {}) as Record<string, unknown>;
  const data = (obj["data"] ?? obj) as Record<string, unknown>;
  return {
    sessionId: typeof data["sessionId"] === "string" ? data["sessionId"] : undefined,
    status: data["status"],
  };
}

/** Extracts `{ qr }` from the several shapes the gateway may return. */
export function extractQr(payload: unknown): string | null {
  const obj = (payload ?? {}) as Record<string, unknown>;
  const candidates: unknown[] = [obj["qr"], (obj["data"] as Record<string, unknown> | undefined)?.["qr"]];
  const nested = obj["data"] as Record<string, unknown> | undefined;
  if (nested) candidates.push(nested["qrCode"], nested["qr_code"]);
  for (const c of candidates) {
    if (typeof c === "string" && c.length > 0) return c;
  }
  return null;
}

export async function fetchSession(client: GatewayClient, sessionId: string): Promise<GatewaySession> {
  const payload = await client.get(`/sessions/${encodeURIComponent(sessionId)}`);
  const { status } = pickSession(payload);
  return { sessionId, status: normalizeStatus(status), raw: payload };
}

export async function listSessions(client: GatewayClient): Promise<GatewaySession[]> {
  const payload = await client.get<unknown>("/sessions");
  const arr = Array.isArray(payload) ? payload : ((payload as Record<string, unknown>)["data"] as unknown);
  if (!Array.isArray(arr)) return [];
  return arr.map((item) => {
    const obj = (item ?? {}) as Record<string, unknown>;
    const sessionId = typeof obj["sessionId"] === "string" ? obj["sessionId"] : "";
    return { sessionId, status: normalizeStatus(obj["status"]), raw: item };
  });
}

export type SessionAction = "start" | "stop" | "restart" | "logout";

export async function performAction(client: GatewayClient, sessionId: string, action: SessionAction): Promise<unknown> {
  return client.post(`/sessions/${encodeURIComponent(sessionId)}/${action}`);
}

export async function fetchQr(client: GatewayClient, sessionId: string): Promise<{ status: NormalizedStatus; qr: string | null; raw: unknown }> {
  const payload = await client.get(`/sessions/${encodeURIComponent(sessionId)}/qr`);
  const obj = (payload ?? {}) as Record<string, unknown>;
  const data = (obj["data"] ?? obj) as Record<string, unknown>;
  return {
    status: normalizeStatus(data["status"] ?? obj["status"]),
    qr: extractQr(payload),
    raw: payload,
  };
}

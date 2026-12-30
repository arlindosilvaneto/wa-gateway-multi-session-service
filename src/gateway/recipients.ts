import type { GatewayClient } from "./client.js";

/** The recipient number is not registered on WhatsApp in any usable form. */
export class RecipientUnreachableError extends Error {
  readonly number: string;

  constructor(number: string) {
    super(`Recipient ${number} is not reachable on WhatsApp`);
    this.name = "RecipientUnreachableError";
    this.number = number;
  }
}

export interface ResolvedRecipient {
  /** Fully qualified JID, e.g. `553171616915@s.whatsapp.net` or `123@g.us`. */
  jid: string;
  /** True when the gateway confirmed the number exists. False means the proxy
   * passed the input through untouched (non-BR format, groups, or the number
   * check itself was unavailable). */
  verified: boolean;
}

// Brazil mobile: country 55 + 2-digit area + leading 9 + 8 subscriber digits.
// WhatsApp registers some of these numbers WITHOUT the 9, so a send to the
// 9-form sits PENDING forever. Only this shape triggers a number check.
const BR_MOBILE_WITH_NINE = /^55(\d{2})9(\d{8})$/;

interface CheckResult {
  number: string;
  exists: boolean;
  jid: string;
}

async function checkNumbers(
  gateway: GatewayClient,
  sessionId: string,
  numbers: string[],
): Promise<Map<string, CheckResult>> {
  const payload = await gateway.post<unknown>(`/chat/${encodeURIComponent(sessionId)}/check`, { numbers });
  const obj = (payload ?? {}) as Record<string, unknown>;
  const data = (obj["data"] ?? {}) as Record<string, unknown>;
  const results = Array.isArray(data["results"]) ? (data["results"] as CheckResult[]) : [];
  const byNumber = new Map<string, CheckResult>();
  for (const r of results) {
    if (r && typeof r.number === "string") byNumber.set(r.number, r);
  }
  return byNumber;
}

/**
 * Resolves an app-provided recipient into the JID the gateway must send to.
 * Plain digits and `@s.whatsapp.net` input are treated as individual numbers;
 * `@g.us` / `@lid` pass through untouched. Brazilian mobiles carrying the 9th
 * digit are verified with the gateway number check and transparently retried
 * without the 9 when the 9-form is not registered.
 *
 * A failed check call fails open (today's pass-through behavior); only an
 * authoritative "not registered in either form" throws.
 */
export async function resolveRecipientJid(
  gateway: GatewayClient,
  sessionId: string,
  raw: string,
): Promise<ResolvedRecipient> {
  const input = raw.trim();
  const at = input.indexOf("@");
  if (at >= 0) {
    const user = input.slice(0, at);
    const host = input.slice(at + 1).toLowerCase();
    if (host !== "s.whatsapp.net") return { jid: input, verified: false };
    if (!/^\d+$/.test(user)) return { jid: `${input}@s.whatsapp.net`, verified: false };
    return resolveDigits(gateway, sessionId, user);
  }
  if (!/^\d+$/.test(input)) return { jid: `${input}@s.whatsapp.net`, verified: false };
  return resolveDigits(gateway, sessionId, input);
}

async function resolveDigits(
  gateway: GatewayClient,
  sessionId: string,
  digits: string,
): Promise<ResolvedRecipient> {
  const plain = `${digits}@s.whatsapp.net`;
  const br = BR_MOBILE_WITH_NINE.exec(digits);
  if (!br) return { jid: plain, verified: false };
  const stripped = `55${br[1]}${br[2]}`;
  let results: Map<string, CheckResult>;
  try {
    results = await checkNumbers(gateway, sessionId, [digits]);
  } catch {
    return { jid: plain, verified: false };
  }
  const direct = results.get(digits);
  if (direct?.exists) {
    return { jid: direct.jid || plain, verified: true };
  }
  let fallback: Map<string, CheckResult>;
  try {
    fallback = await checkNumbers(gateway, sessionId, [stripped]);
  } catch {
    return { jid: plain, verified: false };
  }
  const resolved = fallback.get(stripped);
  if (resolved?.exists) {
    return { jid: resolved.jid || `${stripped}@s.whatsapp.net`, verified: true };
  }
  throw new RecipientUnreachableError(digits);
}

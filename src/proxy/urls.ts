import { lookup } from "node:dns/promises";

const BLOCKED_SUFFIXES = [".local", ".internal", ".lan", ".localhost", ".home", ".corp"];

/** True for IPv4 literals that must never be a forward target. Exported for tests. */
export function isBlockedIpv4(host: string): boolean {
  if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(host)) return false;
  const [a, b] = host.split(".").map(Number);
  const first = a ?? 0;
  const second = b ?? 0;
  if (first === 10 || first === 127 || first === 0) return true;
  if (first === 172 && second >= 16 && second <= 31) return true;
  if (first === 192 && second === 168) return true;
  if (first === 169 && second === 254) return true;
  if (first === 100 && second >= 64 && second <= 127) return true;
  return first > 223;
}

/** True for any IP (v4 or v6) that must never be a forward target. */
export function isBlockedIp(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower.includes(".")) {
    // IPv4 or IPv4-mapped IPv6 (::ffff:1.2.3.4).
    const v4 = lower.includes(":") ? (lower.split(":").pop() ?? "") : lower;
    return isBlockedIpv4(v4);
  }
  if (lower === "::1" || lower === "::") return true;
  const first = lower.split(":")[0] ?? "";
  // fe80::/9 covers link-local (fe80::/10) plus deprecated site-local (fec0::/10).
  if (/^fe[89abcdef][0-9a-f]*$/.test(first)) return true;
  if (/^f[cd][0-9a-f]*$/.test(first)) return true;
  return false;
}

/**
 * Layer 1 (sync): scheme, host shape, literal IPs. DNS-answered names are
 * handled by resolvePublicHost / fetchToPublicUrl below.
 */
export function publicUrlError(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "must be a valid URL";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return "only http(s) URLs are allowed";
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || BLOCKED_SUFFIXES.some((s) => host === s.slice(1) || host.endsWith(s))) {
    return "private host names are not allowed";
  }
  if (host.includes(":")) return "IPv6 literals are not allowed";
  if (isBlockedIpv4(host)) return "private or reserved IPv4 addresses are not allowed";
  return null;
}

/**
 * Layer 2: fetch wrapper that resolves the hostname first and refuses to
 * send when any answer is non-public. Redirects are never followed
 * (redirect: "manual"); a 3xx is returned as-is for the caller to treat as
 * failure. Set allowPrivate for local dev/test consumers only.
 * Residual risk: DNS rebinding between check and fetch (TOCTOU).
 */
export async function fetchToPublicUrl(
  value: string,
  init: RequestInit,
  opts?: { allowPrivate?: boolean },
): Promise<Response> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`refused callback URL: must be a valid URL`);
  }
  if (!opts?.allowPrivate) {
    let addresses: string[];
    try {
      addresses = (await lookup(url.hostname, { all: true })).map((a) => a.address);
    } catch {
      throw new Error(`refused callback URL: host could not be resolved`);
    }
    if (addresses.some((ip) => isBlockedIp(ip))) {
      throw new Error(`refused callback URL: host resolves to a non-public address`);
    }
  }
  return fetch(url, { ...init, redirect: "manual" });
}

/**
 * Layer 2 (ensure-time helper): resolves the hostname and rejects
 * private/reserved answers. Catches DNS names (e.g. *.nip.io) that literal
 * checks cannot see. Unresolvable hosts pass here — delivery-time
 * fetchToPublicUrl re-checks and refuses, so a bad name can never receive
 * tenant data; it just fails delivery with a logged event.
 * Returns an error string, or null when clear.
 */
export async function resolvePublicHost(value: string): Promise<string | null> {
  let host: string;
  try {
    host = new URL(value).hostname;
  } catch {
    return "must be a valid URL";
  }
  if (isBlockedIpv4(host)) return "private or reserved IPv4 addresses are not allowed";
  let addresses: string[];
  try {
    addresses = (await lookup(host, { all: true })).map((a) => a.address);
  } catch {
    return null;
  }
  if (addresses.some((ip) => isBlockedIp(ip))) {
    return "host resolves to a non-public address";
  }
  return null;
}

import { GatewayError } from "../errors.js";

export interface GatewayClientOptions {
  baseUrl: string;
  apiKey: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15000;

/**
 * Thin typed wrapper over the WA-AKG gateway HTTP API. Knows the base URL
 * and the single gateway API key; every method maps failures to GatewayError
 * so routes can translate them into the stable error envelope.
 */
export class GatewayClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: GatewayClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async get<T>(path: string): Promise<T> {
    return this.request<T>("GET", path);
  }

  async post<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>("POST", path, body);
  }

  async put<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>("PUT", path, body);
  }

  async delete<T>(path: string): Promise<T> {
    return this.request<T>("DELETE", path);
  }

  /** Raw binary fetch for media downloads; caller streams the body. */
  async getBinary(path: string): Promise<{ contentType: string | null; body: ReadableStream<Uint8Array> | null }> {
    const res = await this.raw("GET", path);
    if (!res.ok) {
      throw new GatewayError(res.status, await safeBody(res));
    }
    return {
      contentType: res.headers.get("content-type"),
      body: res.body,
    };
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.raw(method, path, body);
    const payload = (await safeBody(res)) as T;
    if (!res.ok) {
      throw new GatewayError(res.status, payload);
    }
    return payload;
  }

  private async raw(method: string, path: string, body?: unknown): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const init: RequestInit = {
        method,
        headers: { "X-API-Key": this.apiKey },
        signal: controller.signal,
      };
      if (body !== undefined) {
        (init.headers as Record<string, string>)["Content-Type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      return await this.fetchFn(`${this.baseUrl}${path}`, init);
    } finally {
      clearTimeout(timer);
    }
  }
}

async function safeBody(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => "");
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

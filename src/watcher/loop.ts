import type { TypedApp } from "../proxy/types.js";
import { z } from "zod";
import { GatewayError } from "../errors.js";
import { GatewayClient } from "../gateway/client.js";
import { isTransitional, isUp, listSessions, type NormalizedStatus } from "../gateway/sessions.js";
import { fetchToPublicUrl } from "../proxy/urls.js";
import { TenantStore } from "../tenants/store.js";
import { requirePlatformKey } from "../proxy/auth.js";
import type { AppConfig } from "../config.js";

const MAX_RETRIES = 5;

export function nextRetryDelayMs(attempt: number): number {
  const delays = [30_000, 60_000, 120_000, 300_000, 600_000];
  return delays[Math.min(attempt, delays.length - 1)] ?? 600_000;
}

interface AttemptState {
  count: number;
  nextRetryAt: number;
}

export interface WatcherDeps {
  config: AppConfig;
  store: TenantStore;
  gateway: GatewayClient;
  now?: () => number;
}

/**
 * Polls gateway sessions and restarts dropped ones. Never touches tenants
 * that are PAUSED or inside a switch grace window — those are deliberate
 * customer states, not failures.
 */
export class SessionWatcher {
  private attempts = new Map<string, AttemptState>();
  private lastCheck = new Map<string, string>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: WatcherDeps) {}

  start(): void {
    if (this.timer || !this.deps.config.WATCH_ENABLED) return;
    this.timer = setInterval(() => {
      void this.pollOnce().catch(() => undefined);
    }, this.deps.config.WATCH_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  restartsFor(tenantId: string): number {
    return this.attempts.get(tenantId)?.count ?? 0;
  }

  lastCheckFor(tenantId: string): string | null {
    return this.lastCheck.get(tenantId) ?? null;
  }

  async pollOnce(): Promise<void> {
    const { store, gateway } = this.deps;
    const now = this.deps.now?.() ?? Date.now();
    let sessions;
    try {
      sessions = await listSessions(gateway);
    } catch {
      return;
    }
    const bySessionId = new Map(sessions.map((s) => [s.sessionId, s.status]));
    const tenants = await store.listTenants();
    for (const tenant of tenants) {
      this.lastCheck.set(tenant.tenantId, new Date(now).toISOString());
      const status: NormalizedStatus = bySessionId.get(tenant.sessionId) ?? "UNKNOWN";
      // A stuck NEEDS_ATTENTION keeps its flag until the tenant re-scans;
      // only a live CONNECTED clears it.
      const stuckNeedsAttention = tenant.status === "NEEDS_ATTENTION" && !isUp(status);
      if (!stuckNeedsAttention) {
        await store.recordStatus(tenant.tenantId, status);
      }
      if (tenant.desiredState !== "ACTIVE") continue;
      if (tenant.graceUntil && tenant.graceUntil.getTime() > now) continue;
      if (isUp(status)) {
        this.attempts.delete(tenant.tenantId);
        if (tenant.graceUntil) await store.setGrace(tenant.tenantId, null);
        continue;
      }
      if (isTransitional(status)) continue;
      const attempt = this.attempts.get(tenant.tenantId) ?? { count: 0, nextRetryAt: 0 };
      if (attempt.count >= MAX_RETRIES) {
        if (tenant.status !== "NEEDS_ATTENTION") {
          await store.recordStatus(tenant.tenantId, "NEEDS_ATTENTION");
          await store.logEvent(tenant.tenantId, "watcher.needs_attention", `status=${status}`);
          await this.notify(tenant.tenantId, tenant.notifyUrl, {
            tenantId: tenant.tenantId,
            sessionId: tenant.sessionId,
            status: "NEEDS_ATTENTION",
            reason: `Session is ${status} after ${attempt.count} restarts. Re-scan the QR to recover.`,
          });
        }
        continue;
      }
      if (now < attempt.nextRetryAt) continue;
      try {
        await gateway.post(`/sessions/${encodeURIComponent(tenant.sessionId)}/restart`);
        await store.logEvent(tenant.tenantId, "watcher.restarted", `status=${status}`);
      } catch (err) {
        if (err instanceof GatewayError && err.status >= 500) {
          try {
            await gateway.post(`/sessions/${encodeURIComponent(tenant.sessionId)}/start`);
            await store.logEvent(tenant.tenantId, "watcher.restarted", `fallback=start status=${status}`);
          } catch {
            await store.logEvent(tenant.tenantId, "watcher.restart_failed", `status=${status}`);
          }
        } else {
          await store.logEvent(tenant.tenantId, "watcher.restart_failed", `status=${status}`);
        }
      }
      const next = attempt.count + 1;
      this.attempts.set(tenant.tenantId, { count: next, nextRetryAt: now + nextRetryDelayMs(next - 1) });
    }
  }

  private async notify(tenantId: string, notifyUrl: string | null, payload: unknown): Promise<void> {
    if (!notifyUrl) return;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      try {
        await fetchToPublicUrl(
          notifyUrl,
          {
            method: "POST",
            headers: { "content-type": "application/json", "x-tenant-id": tenantId },
            body: JSON.stringify(payload),
            signal: controller.signal,
          },
          { allowPrivate: this.deps.config.ALLOW_PRIVATE_CALLBACKS },
        );
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // Best-effort: the NEEDS_ATTENTION state itself is the durable signal.
    }
  }
}

export async function registerWatcherRoutes(
  app: TypedApp,
  deps: { config: AppConfig; watcher: SessionWatcher; store: TenantStore },
): Promise<void> {
  app.route({
    method: "GET",
    url: "/v1/watcher/state",
    preHandler: [requirePlatformKey(deps.config)],
    schema: {
      tags: ["ops"],
      summary: "Watcher state per session",
      security: [{ platformKey: [] }],
      response: {
        200: z.array(
          z.object({
            tenantId: z.string(),
            sessionId: z.string(),
            desiredState: z.string(),
            lastStatus: z.string(),
            lastCheck: z.string().nullable(),
            restarts: z.number(),
          }),
        ),
      },
    },
    handler: async () => {
      const tenants = await deps.store.listTenants();
      return tenants.map((t) => ({
        tenantId: t.tenantId,
        sessionId: t.sessionId,
        desiredState: t.desiredState,
        lastStatus: t.status,
        lastCheck: deps.watcher.lastCheckFor(t.tenantId),
        restarts: deps.watcher.restartsFor(t.tenantId),
      }));
    },
  });
}

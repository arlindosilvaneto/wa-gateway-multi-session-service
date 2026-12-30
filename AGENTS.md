# AGENTS.md — wa-gateway-multi-session-service

> Service proxy (façade) in front of the WA-AKG WhatsApp gateway to give a
> multi-tenant application a stable tenant-oriented API over gateway sessions.
> Upstream gateway: https://github.com/mrifqidaffaaditya/WA-AKG (external
> dependency — do not fork, patch, or reimplement it here).

## 1. What this service is

1. A thin HTTP proxy / façade over one WA-AKG gateway instance.
2. It maps **our caller's `tenantId` → one gateway `sessionId`** (1:1 at launch;
   schema and code must stay 1:N-ready).
3. It translates tenant-scoped routes into gateway routes, so the tenant app
   never handles raw gateway session IDs or the gateway API key.
4. It provides a minimal self-serve UI so each tenant's own staff pair and
   re-pair their number (QR pairing, connection status). The platform never
   scans, pairs, or re-pairs for a tenant.
5. It watches gateway session health and auto-restarts dropped sessions.
6. It relays inbound messages: the proxy owns one webhook per gateway session
   and forwards events to the tenant's consumer URL (`inboundUrl`).
7. It streams media both ways without storing bytes: outbound multipart
   pass-through, inbound fetch streamed from the gateway to the tenant.

Non-goals at launch: message storage, auto-reply/bot logic, scheduler UI,
multi-gateway sharding, billing. Those stay in the tenant app or in WA-AKG.

## 2. Upstream gateway contract (WA-AKG)

- Base URL (configurable): `GATEWAY_BASE_URL`, default `http://localhost:3000/api`.
- Auth: every gateway request carries `X-API-Key: <GATEWAY_API_KEY>`.
  Key format upstream is `wag_` + 32 chars. Never expose this key to tenants.
- Session identity upstream is the path `sessionId` (human name/slug, e.g.
  `session-name`), **not** the Prisma `id`. Always translate to/proxy the
  `sessionId` string form.
- Key endpoints (all prefixed with `/api` upstream):
  - `POST /sessions { name }` — create session
  - `GET /sessions` — list sessions (for the watcher)
  - `GET /sessions/{id}` — one session incl. `status`
  - `POST /sessions/{id}/{action}` — `action ∈ { start, stop, restart, logout }`
  - `GET /sessions/{id}/qr` — QR payload for pairing
  - `GET /sessions/{id}/bot-config`, `POST /sessions/{id}/bot-config` — leave alone
  - `POST /messages/{sessionId}/{jid}/send`, `/media`, `/poll`, `/reply`, etc.
  - `GET /chat/{sessionId}`, `GET /chat/{sessionId}/{jid}`
  - `GET /contacts?sessionId=…`, `GET /groups?sessionId=…`
- Session `status` values observed upstream: `CONNECTED`, `DISCONNECTED`,
  `ZOMBIE` (treat anything not `CONNECTED` as down). QR is only meaningful
  while `DISCONNECTED` and awaiting scan.

## 3. Our façade contract

Base path for tenant app: `/v1/tenants`.

| Tenant-facing route | Gateway translation | Notes |
|---|---|---|
| `PUT /v1/tenants/:tenantId/session` | `POST /api/sessions { name: sessionId }` (idempotent ensure) | Body: `{ displayName?, notifyUrl? }`. Creates mapping + gateway session if missing. Returns `{ tenantId, sessionId, status }`. |
| `GET /v1/tenants/:tenantId/status` | `GET /api/sessions/{sessionId}` | Cached + refreshed status. Returns `{ tenantId, sessionId, status, desiredState }`. |
| `GET /v1/tenants/:tenantId/qr` | `GET /api/sessions/{sessionId}/qr` | JSON `{ status, qr }`; UI polls this. |
| `POST /v1/tenants/:tenantId/session/:action` | `POST /api/sessions/{sessionId}/{action}` | `action ∈ { start, stop, restart, logout }`. `stop` = pause (intent PAUSED, auth kept); `start` = resume (intent ACTIVE, no QR). |
| `POST /v1/tenants/:tenantId/session/switch-phone` | `POST /api/sessions/{id}/logout` then `start`, one server-side step | Opens a 10-min grace window, returns QR/pairing state. Old phone revoked by logout. Re-scan with the new phone; retry just re-shows QR. |
| `POST /v1/tenants/:tenantId/messages/:jid/media` | `POST /api/messages/{sessionId}/{jid}/media` | Multipart (`file`, `type`, `caption?`) passed through verbatim, capped at `MEDIA_MAX_BYTES`. |
| `GET /v1/tenants/:tenantId/media/:messageId` | `GET /api/messages/{sessionId}/download/{messageId}/media` | Streams gateway bytes to the tenant (content type preserved), aborted past `MEDIA_MAX_BYTES`. Never stored. |
| `POST /v1/inbound/gateway` | — (gateway calls us) | Gateway webhook target. Verifies the `X-Webhook-Signature` HMAC against the per-session secret over raw bytes, resolves tenant, forwards to `inboundUrl`. Returns 202 fast; never blocks on the tenant. |
| `POST /v1/tenants/:tenantId/messages/:jid/send` | `POST /api/messages/{sessionId}/{jid}/send` | Body passed through verbatim. Start with `send` + `media`; add more message types by adding pass-through routes, not per-type logic. |
| `DELETE /v1/tenants/:tenantId` | `POST /api/sessions/{sessionId}/logout` + unmap (optional `?deleteGatewaySession=true`) | Default keeps gateway session for audit; flag controls hard delete. |
| `POST /v1/tenants/:tenantId/credentials` | — (local only) | Body: `{ scope: 'ui' \| 'api' \| 'both' }`. Issues a per-tenant bearer token (returned once, stored hashed). Platform-auth only. |

Rules:

- Two-tier auth. Platform ops (ensure, credentials, delete) use
  `Authorization: Bearer <PROXY_API_KEY>`. Tenant traffic (pairing UI + tenant
  app API calls) uses per-tenant tokens (`TenantCredential`, scope `ui`/`api`/
  `both`, verified against stored hashes). We hold the single `GATEWAY_API_KEY`
  server-side; tenants never see it.
- `tenantId` is opaque, caller-supplied (`[a-zA-Z0-9_-]{1,64}`). Never derive it;
  never accept gateway `sessionId` from the tenant app except via the mapping.
- Default `sessionId` derivation: `t-<tenantId>` (sanitized, deterministic).
  Allow explicit override at ensure-time for migrations.
- Pass gateway errors through with status + `upstream` body preserved, plus a
  stable `code` envelope: `{ error: { code, message, upstream? } }`.
- No business logic on message payloads at launch — validate shape (zod),
  forward verbatim.
- Customer intent lives in `TenantSession.desiredState` (`ACTIVE` | `PAUSED`).
  `stop` sets PAUSED, `start` sets ACTIVE, `switch-phone` sets a 10-min
  `graceUntil`. The watcher restarts only ACTIVE sessions outside grace — it
  never fights a deliberate pause or an in-progress switch.
- Inbound: `PUT session` accepts `{ displayName?, notifyUrl?, inboundUrl? }`.
  `notifyUrl` gets health events (DOWN / NEEDS_ATTENTION); `inboundUrl` gets
  message events. If `inboundUrl` is unset, signed inbound events are dropped
  after logging (never error the gateway delivery).
- Callback URLs are validated at ensure time (scheme, literal private hosts,
  resolved addresses) and re-checked per delivery with redirects disabled.
  Unsigned delivery is rejected whenever the tenant has no stored secret
  (fail closed). `ALLOW_PRIVATE_CALLBACKS=true` is dev/test only.
- Inbound forwarding is at-least-once *attempted*: per-tenant timeout + 3
  retries with backoff, every attempt logged to `session_event`. Media bytes
  never ride the webhook — events carry `messageId`, the tenant fetches bytes
  via the media endpoint.

## 4. Persistence (locked: Prisma + SQLite)

Prisma ORM with the `sqlite` provider for now so the schema stays portable to
Postgres later. No raw `better-sqlite3` access outside Prisma. Keep the schema
free of provider-specific native types so switching provider is a config
+ migration change, not a code change.

Minimal table (1:N-ready, enforced 1:1 for now):

```prisma
model TenantSession {
  tenantId    String   @id
  sessionId   String   @unique
  displayName String?
  status      String   @default("UNKNOWN")
  desiredState String  @default("ACTIVE") // ACTIVE | PAUSED
  graceUntil  DateTime?
  webhookSecret String? // per-session inbound secret
  notifyUrl   String?
  inboundUrl  String?
  lastSeenAt  DateTime?
  createdAt   DateTime @default(now())
  updatedAt   DateTime @updatedAt
}

model TenantCredential {
  id        String   @id @default(cuid())
  tenantId  String
  keyHash   String
  scope     String   @default("both") // ui | api | both
  createdAt DateTime @default(now())
}
```

- A unique index on `sessionId` prevents double-mapping.
- v2 multi-session = add `slot`/`label` column; do not add a second table now.

## 5. Watcher / auto-restart

- Poll `GET /api/sessions` every `WATCH_INTERVAL_MS` (default 30_000).
- For each mapped `sessionId` with `desiredState == ACTIVE` and no live
  `graceUntil`: if status is `DISCONNECTED`/`ZOMBIE` (or missing from list),
  `POST /api/sessions/{id}/restart` (fall back to `start` on 5xx), with
  exponential backoff per session (max `WATCH_MAX_RETRIES`, then mark
  `NEEDS_ATTENTION`, `POST` the tenant `notifyUrl` (if set), and stop retrying
  until the tenant re-scans or a manual action). PAUSED and in-grace sessions
  are skipped entirely. The tenant re-pairing their own QR is the only way
  out of `NEEDS_ATTENTION`.
- Do not restart `CONNECTED` sessions. Do not restart unmapped sessions.
- Expose `GET /v1/health` (proxy liveness) and `GET /v1/watcher/state`
  (per-session: last status, last check, restart count) for ops.
- Log every restart decision with `tenantId`, `sessionId`, old status, and result.

## 6. UI (minimal, server-rendered)

- `GET /ui/tenants/:tenantId` (bearer: tenant `ui`-scoped token) — status card,
  QR image (auto-refresh every 5s while disconnected), buttons: Pause / Resume /
  Restart / Disconnect / Switch phone (guided wizard: confirm → logout+start →
  scan with new phone or pairing code). A token only ever shows its own tenant:
  no cross-tenant list, no tenant picker. (A platform status overview may come
  later; it is not the tenant UI.)
- No auth framework on UI at launch: the per-tenant token gate is the auth.
  No SPA build step — plain HTML + tiny `fetch` polling script. QR rendered
  from the `qr` string returned by the gateway (client-side `qrcode` lib or
  `<img>` from a `/qr.png` helper — pick one).

## 7. Tech stack (locked unless this file is updated)

- Runtime: Node.js 20+, TypeScript strict, ESM.
- HTTP: Fastify (locked) with `@fastify/static` for the UI assets.
- Validation: zod. Logging: pino. Config: `dotenv` + zod-validated env.
- OpenAPI: `@fastify/swagger` + `@fastify/swagger-ui` + `fastify-type-provider-zod`
  (single source of truth: zod schemas generate the spec, no hand-written YAML).
  Serve Swagger UI at `GET /docs` and the raw spec at `GET /docs/json` for
  codegen. Spec covers our façade only, versioned alongside the service.
- ORM: Prisma with SQLite provider (locked, see §4).
- Tests: `vitest` (unit: mapping, translation, watcher backoff) + one
  end-to-end smoke test against a stubbed gateway (msw or tiny stub server).
- Lint/format: `eslint` + `prettier`. No `any` without justification.

Required env:

```sh
PORT=8080
GATEWAY_BASE_URL=http://localhost:3000/api
GATEWAY_API_KEY=wag_...
PROXY_API_KEY=change-me
WATCH_ENABLED=true
WATCH_INTERVAL_MS=30000
DATABASE_URL=file:./data/proxy.db
PROXY_PUBLIC_BASE=https://proxy.example.com
MEDIA_MAX_BYTES=16777216
ALLOW_PRIVATE_CALLBACKS=false # dev/test only: allow tenant callbacks to private hosts
```

## 8. Repo layout (create as implemented)

```text
src/
  config.ts          # env parsing + validation
  gateway/           # WA-AKG client (baseUrl, apiKey, session/message/chat fns)
  tenants/           # mapping store + ensure/unmap logic (Prisma)
  proxy/             # Fastify routes: tenant façade + error envelope
  watcher/           # poll loop, backoff, restart policy
  ui/                # server-rendered pages + static assets
  index.ts           # composition root (Fastify bootstrap)
prisma/
  schema.prisma      # datasource sqlite, TenantSession model
tests/               # unit + stub-gateway smoke
docs/                # sequence diagrams, gateway API notes
```

## 9. Implementation order

1. Gateway client + `PUT status` + error envelope + `/docs` skeleton (spec valid from the first route) + stub-gateway smoke test.
2. Tenant store + ensure/status/action routes.
3. Generic message pass-through (`send`, then multipart `media`).
4. Inbound relay: webhook ensure + `/v1/inbound/gateway` + forward to `inboundUrl`.
5. Inbound media fetch (stream-through) + `MEDIA_MAX_BYTES` enforcement.
6. Token-scoped per-tenant UI + QR polling + Pause/Resume/switch-phone wizard.
7. Watcher loop + backoff + intent/grace + `/watcher/state`.
6. Docker (done: `Dockerfile`, `docker-compose.yml`, `.env.example` validate via
   `docker compose --env-file .env.example config -q`; K8s notes in
   `docs/k8s-migration.md`) + README runbook.

## 10. Conventions for agents

- Treat the gateway as a black box: verify behavior against its
  `swagger.json` / `docs/API-QUICK-REFERENCE.md`, never by reading Baileys internals.
- Every new proxied endpoint needs: route, zod request/response schemas
  (registered through the type provider so they appear in the spec),
  gateway translation fn, one unit test with a stubbed gateway, a row in §3
  above, and a visible check that it renders in `/docs`. A route with no
  schemas is not done.
- The `/docs/json` spec must stay valid OpenAPI: add a test that fetches it
  and validates it (e.g. against the OpenAPI schema) on every change.
- Document both auth tiers in the spec (`bearerAuth`: platform key vs
  per-tenant token, with per-route scopes). Passthrough bodies use zod
  `passthrough()` schemas, never `any`.
- Keep tenant ↔ session translation in exactly one module (`tenants/`); routes
  and watcher must call it, never build `sessionId` strings inline.
- Prefer small PR-sized commits; update this file when a locked decision (§7–§8)
  changes. Do not widen scope (no bot/scheduler/webhook features) without an
  explicit user request.
- Before finishing any change: run the project's test + lint commands and
  confirm they pass against a stubbed (not real) gateway.

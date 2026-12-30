# wa-gateway-multi-session-service

Tenant-oriented proxy (façade) over one [WA-AKG](https://github.com/mrifqidaffaaditya/WA-AKG)
WhatsApp gateway. The tenant app talks tenant IDs; the proxy translates them to
gateway sessions, serves QR pairing staff-side, relays inbound events and media,
and auto-restarts dropped sessions. Full contract: [AGENTS.md](AGENTS.md).

## Prerequisites

- Docker + Docker Compose v2 (for the full local stack), **or** Node.js 20+
  (for running the proxy against an existing gateway).
- A WA-AKG gateway you can reach (local container or remote URL) and its
  API key (`wag_…`, created in gateway Dashboard → Settings → API Keys).
- `openssl` (to generate secrets).

## 1. Configure

```bash
cp .env.example .env
```

| Variable | Required | Default | What it does |
|---|---|---|---|
| `PORT` | no | `8080` | Proxy listen port (host side). |
| `GATEWAY_BASE_URL` | yes | — | Gateway API base. In compose: `http://wa-gateway:3000/api`. Outside compose: your gateway URL. |
| `GATEWAY_API_KEY` | yes | — | Single gateway key, held server-side only. It lives in the gateway's MySQL, so a gateway DB wipe invalidates it: mint a new one (dashboard → Settings → API Keys, or `POST /api/user/api-key` as admin) and restart the proxy. |
| `PROXY_API_KEY` | yes | — | Platform key for admin ops (ensure, credentials, delete). Generate: `openssl rand -hex 32`. |
| `WATCH_ENABLED` | no | `true` | Session health watcher on/off. |
| `WATCH_INTERVAL_MS` | no | `30000` | Watcher poll cadence. |
| `DATABASE_URL` | no | `file:./data/proxy.db` | SQLite location (compose overrides to `/data/proxy.db`). |
| `PROXY_PUBLIC_BASE` | for inbound | — | Public proxy URL, advertised to the gateway when registering session webhooks. Without it, webhook registration is skipped and inbound relay stays off. Tenant webhook secrets are still issued, so enabling it later just works. |
| `ALLOW_PRIVATE_CALLBACKS` | no | `false` | Dev/test only: let `notifyUrl`/`inboundUrl` resolve to private hosts (e.g. a localhost stub). Never true in production. |
| `MEDIA_MAX_BYTES` | no | `16777216` | Max media size each way (16 MiB). |
| `MYSQL_ROOT_PASSWORD` | yes (compose) | — | Gateway DB password (compose stack only). |
| `MYSQL_DATABASE` | no | `wa_akg` | Gateway DB name. |
| `AUTH_SECRET` | yes (compose) | — | Gateway session secret, min 32 chars. Generate: `openssl rand -base64 32`. |
| `BASE_URL` / `NEXTAUTH_URL` | no | `http://localhost:3000` | Gateway public URL. |
| `BAILEYS_LOG_LEVEL` | no | `error` | Gateway WhatsApp log verbosity. |
| `TZ` | no | `Asia/Jakarta` | Gateway timezone. |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | yes (compose) | — | Gateway dashboard admin (compose stack only). |

Per-tenant tokens are **not** env vars — issue them via
`POST /v1/tenants/:id/credentials` and hand each to the tenant out of band.

## 2. Run (compose: proxy + gateway + MySQL)

```bash
docker compose up --build
```

- Proxy: <http://localhost:8080> — API under `/v1`, pairing UI under `/ui`,
  OpenAPI at `/docs`, health at `/v1/health`.
- Gateway dashboard: <http://localhost:3000> (log in with `ADMIN_EMAIL`).
- The gateway builds from the `upstream/wa-akg` checkout (a shallow clone of
  upstream `main`; not committed — recreate it with
  `sh scripts/setup-upstream.sh`), which carries one build-only patch vs
  upstream — no runtime code differs. Upstream's Dockerfile sets
  `NODE_ENV=production` before `npm ci`, so dev dependencies (including the
  Prisma CLI) are missing and the floating `npx prisma` resolves to Prisma 8,
  which cannot build this Prisma 5 project. The patch (versioned at
  `upstream/wa-akg.Dockerfile.patch`) adds `--include=dev` to the install,
  installs the pinned Prisma 5 CLI alongside `tsx`, and asserts both exist at
  build time. Refresh with `git -C upstream/wa-akg pull`, then re-run the
  setup script (it skips already-patched files).

Talking to a gateway that already runs elsewhere? Point at it instead:

```bash
GATEWAY_BASE_URL=https://gateway.example.com/api docker compose up --no-deps proxy
```

## 3. Onboard a tenant (no engineering needed past this point)

`TENANT` is 1–64 chars: letters, numbers, `-` or `_`. The platform key is
`PROXY_API_KEY` from `.env`; the tenant token comes from step 2 and is shown
only once — hand it to the tenant's staff out of band.

```bash
PROXY=http://localhost:8080
TENANT=acme

# 1. Map tenant → gateway session (platform key, idempotent). Re-run this
#    after a gateway DB wipe: it recreates the upstream session.
curl -X PUT $PROXY/v1/tenants/$TENANT/session \
  -H "Authorization: Bearer $PROXY_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"displayName":"Acme Test"}'
# Optionally add "notifyUrl" (health events) and "inboundUrl" (message
# events) to the JSON body, now or later.

# 2. Issue the tenant token (platform key).
curl -X POST $PROXY/v1/tenants/$TENANT/credentials \
  -H "Authorization: Bearer $PROXY_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"scope":"both"}'

# 3. Start the session so it emits a QR (tenant token).
curl -X POST $PROXY/v1/tenants/$TENANT/session/start \
  -H "Authorization: Bearer $TENANT_TOKEN"
```

4. Staff pair by opening
   `http://localhost:8080/ui/tenants/$TENANT?token=$TENANT_TOKEN` and
   scanning the QR with WhatsApp → Linked devices (or fetch the raw payload
   via `GET /v1/tenants/:id/qr`). Confirm with
   `GET /v1/tenants/:id/status` until it reads `CONNECTED`.
5. Tenant app sends with its token: `POST /v1/tenants/:id/messages/:jid/send`.
   Full spec with examples: `/docs`. Every call above (plus messaging,
   media, and admin routes) is also saved as runnable REST Client requests
   in [requests.http](requests.http) — set `@platformKey`, run the first
   two, paste the token into `@tenantToken`, and go.

Pause, resume, and phone switches are tenant actions in the same UI —
see [AGENTS.md](AGENTS.md) §5–§6 for the intent and grace rules.

## 4. Develop

```bash
npm install          # dependencies
npm run dev          # Fastify + watcher, gateway via GATEWAY_BASE_URL
npm test             # vitest + stub-gateway smoke
docker compose --env-file .env.example config -q   # validate compose edits
```

Conventions that keep `/docs` true: every route declares zod
request/response schemas (no schema = not done), tenant↔session translation
lives in exactly one module, and the gateway is treated as a black box.
Diagrams: [docs/architecture.md](docs/architecture.md). K8s later:
[docs/k8s-migration.md](docs/k8s-migration.md).

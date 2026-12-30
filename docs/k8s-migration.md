# Kubernetes migration notes (for later)

Local runs on Docker Compose; this file records the decisions to revisit when
moving to Kubernetes. No manifests yet — this is the checklist, not the move.

## Service mapping

| Compose service | Kubernetes object | Notes |
|---|---|---|
| `proxy` | Deployment + Service + Ingress | Stateless code; state lives in the DB file/volume |
| `proxy-data` volume | PVC (`ReadWriteOnce`) | SQLite = exactly 1 replica while on SQLite |
| `wa-gateway` | Separate Deployment (or external URL) | Keep upstream on its own release cycle; never merge into our image |
| `wa-db` (MySQL) | Managed DB preferred (RDS/Cloud SQL) | Do not run prod MySQL as a bare pod with ephemeral storage |
| Env (`GATEWAY_API_KEY`, `PROXY_API_KEY`, …) | Sealed Secrets / external-secrets | Same key names; values never in the image or repo |
| Healthchecks | `readinessProbe` + `livenessProbe` | Reuse `/v1/health` (proxy) and gateway `/api/auth/csrf` |

## Pre-migration decisions

1. **SQLite vs Postgres.** SQLite forces `replicas: 1` and a PVC. If HA or
   horizontal scaling matters, switch the Prisma provider to Postgres first
   (schema is provider-neutral by design), then migrate with `prisma migrate`.
2. **Single replica until then.** Set `replicas: 1` explicitly on the proxy
   Deployment while SQLite is in use; two writers will corrupt the DB file.
3. **Watcher leadership.** With 1 replica the in-process poll loop is fine.
   With N replicas it needs a leader election or a CronJob — decide at
   migration time, not now.
4. **Baileys sessions on gateway restarts.** Gateway auth state lives in its
   `/app/data` volume; give it a PVC too, or expect tenant re-pairing after
   reschedules (tenants re-scan themselves, so this is a notification, not
   an ops incident).
5. **Per-tenant UI auth.** Ingress terminates TLS; the proxy keeps verifying
   per-tenant bearer tokens itself. No auth can be offloaded to Ingress
   without breaking tenant isolation.
6. **Notify egress.** Watcher POSTs to tenant `notifyUrl`s — allow egress to
   tenant HTTPS endpoints via NetworkPolicy, and set timeouts/retries so one
   slow tenant cannot stall the poll loop.
7. **Probes and budgets.** Reuse compose healthchecks as probes; add a
   PodDisruptionBudget only once replicas > 1 (post-Postgres).

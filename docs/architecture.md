# Architecture maps (archify 3.5.0 grid layout)

Four validated views (open the HTML files in a browser). All gates
(validate, deliver, check, browser-check) pass; none is visually reviewed.

- [System overview](../.archify/architecture-proxy-tenants-20261229-185200/proxy-tenants.html) —
  tenant staff, proxy, gateway, and WhatsApp on the local Compose network.
  Tenant actors sit outside the proxy trust boundary; the gateway key never
  leaves the proxy.
- [Tenant flows](../.archify/sequence-tenant-pairing-20261229-185200/tenant-pairing.html) —
  self-serve QR onboarding, outbound send, inbound webhook relay to the
  tenant consumer, media both ways, drop recovery, pause/resume without
  re-scan, and guided phone switch.
- [Session lifecycle](../.archify/lifecycle-session-health-20261229-185200/session-health.html) —
  connection states with watcher restart/backoff; NEEDS_ATTENTION exits only
  through a tenant re-scan.
- [Mapping schema](../.archify/erd-tenant-access-20261229-185200/tenant-access.html) —
  `tenant_session` + `session_event` + `tenant_credential`, portable across
  SQLite and Postgres.

Regenerate after any structural change with the archify skill
(`finalize <type> <candidate.json> <output.html> --quality showcase`).

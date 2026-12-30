-- Backfill per-session webhook secrets for tenants that configured an
-- inbound URL before secrets were issued. Inbound delivery now fails closed
-- without a secret, so every consumer row needs one.
UPDATE tenant_session
SET webhook_secret = lower(hex(randomblob(24)))
WHERE webhook_secret IS NULL AND inbound_url IS NOT NULL;

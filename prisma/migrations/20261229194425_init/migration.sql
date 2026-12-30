-- CreateTable
CREATE TABLE "tenant_session" (
    "tenant_id" TEXT NOT NULL PRIMARY KEY,
    "session_id" TEXT NOT NULL,
    "display_name" TEXT,
    "status" TEXT NOT NULL DEFAULT 'UNKNOWN',
    "desired_state" TEXT NOT NULL DEFAULT 'ACTIVE',
    "grace_until" DATETIME,
    "notify_url" TEXT,
    "inbound_url" TEXT,
    "last_seen_at" DATETIME,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "session_event" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tenant_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "detail" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "session_event_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant_session" ("tenant_id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "tenant_credential" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tenant_id" TEXT NOT NULL,
    "key_hash" TEXT NOT NULL,
    "scope" TEXT NOT NULL DEFAULT 'both',
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "tenant_credential_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant_session" ("tenant_id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "tenant_session_session_id_key" ON "tenant_session"("session_id");

-- CreateIndex
CREATE INDEX "session_event_tenant_id_created_at_idx" ON "session_event"("tenant_id", "created_at");

-- CreateIndex
CREATE INDEX "tenant_credential_tenant_id_idx" ON "tenant_credential"("tenant_id");

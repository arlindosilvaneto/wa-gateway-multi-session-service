import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TenantStore } from "../src/tenants/store.js";
import { createTestDb } from "./db.js";

describe("TenantStore", () => {
  let db: PrismaClient;
  let store: TenantStore;

  beforeAll(() => {
    db = createTestDb();
    store = new TenantStore(db);
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it("upserts a tenant mapping idempotently", async () => {
    await store.upsertTenant({ tenantId: "acme", sessionId: "t-acme", displayName: "Acme" });
    await store.upsertTenant({ tenantId: "acme", sessionId: "t-acme", displayName: "Acme Inc" });
    const mapping = await store.getTenant("acme");
    expect(mapping?.displayName).toBe("Acme Inc");
    expect(mapping?.desiredState).toBe("ACTIVE");
  });

  it("issues and verifies tokens, rejecting wrong ones", async () => {
    const cred = await store.createCredential("acme", "both");
    expect(cred.token).toContain(".");
    const found = await store.verifyToken(cred.token);
    expect(found?.tenantId).toBe("acme");
    expect(found?.scope).toBe("both");
    expect(await store.verifyToken("deadbeef.wrong")).toBeNull();
    expect(await store.verifyToken("not-a-token")).toBeNull();
  });

  it("scopes credentials and isolates tenants", async () => {
    await store.upsertTenant({ tenantId: "other", sessionId: "t-other" });
    const uiOnly = await store.createCredential("other", "ui");
    const found = await store.verifyToken(uiOnly.token);
    expect(found?.tenantId).toBe("other");
    expect(found?.scope).toBe("ui");
  });

  it("records status and intent transitions", async () => {
    await store.recordStatus("acme", "CONNECTED");
    await store.setDesiredState("acme", "PAUSED");
    const mapping = await store.getTenant("acme");
    expect(mapping?.status).toBe("CONNECTED");
    expect(mapping?.desiredState).toBe("PAUSED");
  });
});

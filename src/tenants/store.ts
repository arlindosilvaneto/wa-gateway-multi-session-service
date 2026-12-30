import { compare, hash } from "bcryptjs";
import { randomBytes } from "node:crypto";
import type { PrismaClient, TenantCredential, TenantSession } from "@prisma/client";

/** Prisma nullable columns reject `undefined` under exactOptionalPropertyTypes. */
function nullable<T>(value: T | undefined): T | null {
  return value ?? null;
}

export type DesiredState = "ACTIVE" | "PAUSED";

export interface Credential {
  id: string;
  token: string;
  scope: string;
}

const BCRYPT_ROUNDS = 10;

function newSecret(bytes = 32): string {
  return randomBytes(bytes).toString("hex");
}

/**
 * Persistence for tenant↔session mappings, credentials, and the ops log.
 * All gateway translation lives in routes; this module only stores facts.
 */
export class TenantStore {
  constructor(private readonly db: PrismaClient) {}

  async upsertTenant(input: {
    tenantId: string;
    sessionId: string;
    displayName: string | undefined;
    notifyUrl: string | undefined;
    inboundUrl: string | undefined;
  }): Promise<TenantSession> {
    return this.db.tenantSession.upsert({
      where: { tenantId: input.tenantId },
      create: {
        tenantId: input.tenantId,
        sessionId: input.sessionId,
        displayName: nullable(input.displayName),
        notifyUrl: nullable(input.notifyUrl),
        inboundUrl: nullable(input.inboundUrl),
      },
      update: {
        sessionId: input.sessionId,
        displayName: nullable(input.displayName),
        notifyUrl: nullable(input.notifyUrl),
        inboundUrl: nullable(input.inboundUrl),
      },
    });
  }

  getTenant(tenantId: string): Promise<TenantSession | null> {
    return this.db.tenantSession.findUnique({ where: { tenantId } });
  }

  findBySessionId(sessionId: string): Promise<TenantSession | null> {
    return this.db.tenantSession.findUnique({ where: { sessionId } });
  }

  listTenants(): Promise<TenantSession[]> {
    return this.db.tenantSession.findMany({ orderBy: { tenantId: "asc" } });
  }

  async deleteTenant(tenantId: string): Promise<void> {
    await this.db.tenantSession.delete({ where: { tenantId } });
  }

  async recordStatus(tenantId: string, status: string): Promise<void> {
    await this.db.tenantSession.update({
      where: { tenantId },
      data: { status, lastSeenAt: new Date() },
    });
  }

  async setDesiredState(tenantId: string, desiredState: DesiredState): Promise<void> {
    await this.db.tenantSession.update({ where: { tenantId }, data: { desiredState } });
  }

  async setGrace(tenantId: string, until: Date | null): Promise<void> {
    await this.db.tenantSession.update({ where: { tenantId }, data: { graceUntil: until } });
  }

  async ensureWebhookSecret(tenantId: string): Promise<string> {
    const existing = await this.db.tenantSession.findUnique({
      where: { tenantId },
      select: { webhookSecret: true },
    });
    if (existing?.webhookSecret) return existing.webhookSecret;
    const secret = newSecret(24);
    await this.db.tenantSession.update({ where: { tenantId }, data: { webhookSecret: secret } });
    return secret;
  }

  async logEvent(tenantId: string, kind: string, detail?: string): Promise<void> {
    await this.db.sessionEvent.create({ data: { tenantId, kind, detail: nullable(detail) } });
  }

  /**
   * Issues a bearer token. The plaintext is returned once; only the
   * bcrypt hash plus a sha256 lookup digest are stored.
   */
  async createCredential(tenantId: string, scope: string): Promise<Credential> {
    const id = randomBytes(6).toString("hex");
    const secret = newSecret();
    const token = `${id}.${secret}`;
    await this.db.tenantCredential.create({
      data: { id, tenantId, keyHash: await hash(secret, BCRYPT_ROUNDS), scope },
    });
    return { id, token, scope };
  }

  /** Resolves a presented token to its credential row (or null). */
  async verifyToken(token: string): Promise<(TenantCredential & { tenantId: string }) | null> {
    const dot = token.indexOf(".");
    if (dot < 1) return null;
    const id = token.slice(0, dot);
    const secret = token.slice(dot + 1);
    if (!secret) return null;
    const candidates = await this.db.tenantCredential.findMany({ where: { id } });
    for (const cred of candidates) {
      if (await compare(secret, cred.keyHash)) return cred;
    }
    return null;
  }

  async deleteCredential(tenantId: string, id: string): Promise<void> {
    await this.db.tenantCredential.deleteMany({ where: { tenantId, id } });
  }
}

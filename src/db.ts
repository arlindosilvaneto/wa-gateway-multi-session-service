import { PrismaClient } from "@prisma/client";

/** Shared client (lazy connection; safe to import without a live DB). */
export const db = new PrismaClient();

export type Db = PrismaClient;

export function createDb(datasourceUrl: string): PrismaClient {
  return new PrismaClient({ datasourceUrl });
}

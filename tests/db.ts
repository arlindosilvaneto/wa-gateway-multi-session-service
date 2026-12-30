import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import type { PrismaClient } from "@prisma/client";
import { createDb } from "../src/db.js";

/** Fresh SQLite file with schema pushed; caller closes via $disconnect. */
export function createTestDb(): PrismaClient {
  const dir = mkdtempSync(join(tmpdir(), "proxy-test-"));
  const url = `file:${join(dir, "test.db")}`;
  execFileSync("npx", ["prisma", "db", "push", "--accept-data-loss", "--skip-generate"], {
    env: { ...process.env, DATABASE_URL: url },
    stdio: "pipe",
  });
  return createDb(url);
}

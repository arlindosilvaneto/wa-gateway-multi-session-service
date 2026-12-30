import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(8080),
  GATEWAY_BASE_URL: z.string().url(),
  GATEWAY_API_KEY: z.string().min(1),
  PROXY_API_KEY: z.string().min(1),
  WATCH_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),
  WATCH_INTERVAL_MS: z.coerce.number().int().positive().default(30000),
  DATABASE_URL: z.string().default("file:./data/proxy.db"),
  PROXY_PUBLIC_BASE: z.string().url().optional(),
  MEDIA_MAX_BYTES: z.coerce.number().int().positive().default(16777216),
  ALLOW_PRIVATE_CALLBACKS: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true")
    .describe("Dev/test only: allow tenant callback URLs to resolve to private hosts."),
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return envSchema.parse(env);
}

import multipart from "@fastify/multipart";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import Fastify, { type FastifyError, type FastifyInstance, type FastifyServerOptions } from "fastify";
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import { db, type Db } from "../db.js";
import { errorBody, GatewayError } from "../errors.js";
import { GatewayClient } from "../gateway/client.js";
import { TenantStore } from "../tenants/store.js";
import { SessionWatcher } from "../watcher/loop.js";
import { registerInboundRoute } from "./inbound.js";
import { registerMessageRoutes } from "./messages.js";
import { registerTenantRoutes } from "./tenants.js";
import { registerUiRoutes } from "./ui.js";
import { registerWatcherRoutes } from "../watcher/loop.js";

const healthResponse = z.object({ status: z.literal("ok") });

export interface BuildAppOptions {
  config: AppConfig;
  logger?: boolean;
  db?: Db;
  gateway?: GatewayClient;
}

export interface BuiltApp {
  app: FastifyInstance;
  store: TenantStore;
  gateway: GatewayClient;
  watcher: SessionWatcher;
}

export async function buildApp(options: BuildAppOptions): Promise<BuiltApp> {
  const database = options.db ?? db;
  const store = new TenantStore(database);
  const gateway = options.gateway ?? new GatewayClient({ baseUrl: options.config.GATEWAY_BASE_URL, apiKey: options.config.GATEWAY_API_KEY });
  const watcher = new SessionWatcher({ config: options.config, store, gateway });

  // Access logs drop query strings so tenant UI tokens in ?token= never hit logs.
  const fastifyOptions: FastifyServerOptions = {
    logger:
      (options.logger ?? true)
        ? {
            serializers: {
              req(request) {
                const raw = typeof request.url === "string" ? request.url : "";
                const url = raw.split("?")[0] ?? "";
                return { method: request.method, url };
              },
            },
          }
        : false,
  };
  const app = Fastify(fastifyOptions).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(multipart, {
    limits: { fileSize: options.config.MEDIA_MAX_BYTES, files: 1 },
  });

  await app.register(swagger, {
    openapi: {
      info: { title: "WA Gateway Multi-Session Proxy", version: "0.1.0" },
      servers: [{ url: "/" }],
      components: {
        securitySchemes: {
          platformKey: {
            type: "http",
            scheme: "bearer",
            description: "Platform PROXY_API_KEY for admin ops (ensure, credentials, delete, watcher state).",
          },
          tenantToken: {
            type: "http",
            scheme: "bearer",
            description: "Per-tenant token (scope ui, api, or both). The tenant comes from the token, never the path alone.",
          },
        },
      },
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });

  app.setNotFoundHandler((_request, reply) => {
    return reply.status(404).send(errorBody("NOT_FOUND", "Route not found"));
  });

  app.setErrorHandler((err: FastifyError, _request, reply) => {
    if (err instanceof GatewayError) {
      return reply
        .status(502)
        .send(errorBody("UPSTREAM_ERROR", "Gateway request failed", { status: err.status, body: err.body }));
    }
    if (err.validation) {
      return reply.status(400).send(errorBody("BAD_REQUEST", "Request validation failed"));
    }
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    return reply.status(status).send(errorBody("INTERNAL_ERROR", "Unexpected error"));
  });

  app.route({
    method: "GET",
    url: "/v1/health",
    schema: {
      tags: ["ops"],
      summary: "Proxy liveness",
      response: { 200: healthResponse },
    },
    handler: async () => ({ status: "ok" as const }),
  });

  await registerTenantRoutes(app, { config: options.config, store, gateway });
  await registerMessageRoutes(app, { config: options.config, store, gateway });
  await registerInboundRoute(app, { store, allowPrivateCallbacks: options.config.ALLOW_PRIVATE_CALLBACKS });
  await registerUiRoutes(app, { store, gateway });
  await registerWatcherRoutes(app, { config: options.config, watcher, store });

  return { app, store, gateway, watcher };
}

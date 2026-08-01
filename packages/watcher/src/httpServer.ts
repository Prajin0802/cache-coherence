import express, { type Express } from "express";
import type { Registry } from "prom-client";

export interface HealthStatus {
  status: "ok" | "degraded";
  streamsOpen: number;
}

export interface CreateHttpServerOptions {
  /** Called on every request — reflects live state, not a snapshot taken at server start. */
  getHealth: () => HealthStatus;
  registry: Registry;
}

/** The watcher's operability surface: /health for orchestrators (readiness/liveness probes), /metrics for Prometheus scraping. */
export function createHttpServer(options: CreateHttpServerOptions): Express {
  const app = express();

  app.get("/health", (_req, res) => {
    const health = options.getHealth();
    res.status(health.status === "ok" ? 200 : 503).json(health);
  });

  app.get("/metrics", async (_req, res) => {
    res.set("Content-Type", options.registry.contentType);
    res.send(await options.registry.metrics());
  });

  return app;
}

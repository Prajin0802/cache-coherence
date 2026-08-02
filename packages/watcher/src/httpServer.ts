import express, { type Express } from "express";
import type { Registry } from "prom-client";

export interface HealthStatus {
  status: "ok" | "degraded";
  streamsOpen: number;
}

export interface CreateHttpServerOptions {
  /** Called fresh on every request - live state, not a snapshot from when the server started. */
  getHealth: () => HealthStatus;
  registry: Registry;
}

/** /health for orchestrator probes, /metrics for Prometheus - the watcher's whole operability surface. */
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

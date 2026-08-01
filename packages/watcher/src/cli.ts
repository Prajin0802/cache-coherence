#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { startWatcher } from "./index.js";
import type { WatcherConfig } from "./types.js";

const configPath = process.argv[2] ?? process.env.CACHE_COHERENCE_WATCHER_CONFIG;
if (!configPath) {
  console.error("usage: cache-coherence-watcher <config.json>  (or set CACHE_COHERENCE_WATCHER_CONFIG)");
  process.exit(1);
}

const config = JSON.parse(readFileSync(configPath, "utf-8")) as WatcherConfig;

startWatcher(config, { httpPort: config.httpPort ?? 3100 })
  .then((handle) => {
    const shutdown = (signal: string) => {
      console.error(`received ${signal}, shutting down`);
      handle
        .close()
        .then(() => process.exit(0))
        .catch((err) => {
          console.error("error during shutdown", err);
          process.exit(1);
        });
    };
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
  })
  .catch((err) => {
    console.error("failed to start watcher", err);
    process.exit(1);
  });

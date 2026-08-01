import type { AddressInfo } from "node:net";
import { Registry, Counter } from "prom-client";
import { afterEach, describe, expect, it } from "vitest";
import { createHttpServer } from "../../src/httpServer.js";

describe("createHttpServer", () => {
  let server: import("node:http").Server | undefined;

  afterEach(async () => {
    if (server) await new Promise((resolve) => server!.close(resolve));
    server = undefined;
  });

  it("GET /health returns 200 and the injected status when healthy", async () => {
    const app = createHttpServer({ getHealth: () => ({ status: "ok", streamsOpen: 2 }), registry: new Registry() });
    server = app.listen(0);
    const port = (server.address() as AddressInfo).port;

    const res = await fetch(`http://127.0.0.1:${port}/health`);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", streamsOpen: 2 });
  });

  it("GET /health returns 503 when the injected status is degraded", async () => {
    const app = createHttpServer({ getHealth: () => ({ status: "degraded", streamsOpen: 0 }), registry: new Registry() });
    server = app.listen(0);
    const port = (server.address() as AddressInfo).port;

    const res = await fetch(`http://127.0.0.1:${port}/health`);

    expect(res.status).toBe(503);
  });

  it("GET /metrics returns the registry's Prometheus text exposition format", async () => {
    const registry = new Registry();
    const counter = new Counter({ name: "test_total", help: "test", registers: [registry] });
    counter.inc(3);
    const app = createHttpServer({ getHealth: () => ({ status: "ok", streamsOpen: 1 }), registry });
    server = app.listen(0);
    const port = (server.address() as AddressInfo).port;

    const res = await fetch(`http://127.0.0.1:${port}/metrics`);
    const body = await res.text();

    expect(res.status).toBe(200);
    expect(body).toContain("test_total 3");
  });
});

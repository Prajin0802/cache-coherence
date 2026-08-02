import type { CacheLocator } from "cache-coherence";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { cache } from "./cache.js";
import { ProductModel } from "./Product.js";

function locatorFor(id: string): CacheLocator {
  return { scope: "products", id };
}

// Express 4 doesn't catch a rejected promise from an async handler on its
// own - that just becomes an uncaught exception and takes the process
// down. Learned this the hard way (a bad :id crashed the whole server).
// Wrapping every handler below funnels errors into next(err) instead.
type AsyncHandler = (req: Request, res: Response, next: NextFunction) => Promise<void>;
function asyncHandler(handler: AsyncHandler) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res, next).catch(next);
  };
}

export function createServer(): Express {
  const app = express();
  app.use(express.json());

  app.get("/products", asyncHandler(async (_req, res) => {
    const products = await ProductModel.find().lean();
    res.set("X-Cache-Tier", "db");
    res.json(products);
  }));

  app.post("/products", asyncHandler(async (req, res) => {
    const product = await ProductModel.create(req.body);
    res.set("X-Cache-Tier", "db");
    res.status(201).json(product);
  }));

  app.get("/products/:id", asyncHandler(async (req, res) => {
    // safe to assert - the route requires :id to match at all, TS just
    // can't see that through asyncHandler's generic Request type
    const locator = locatorFor(req.params.id!);
    const { value, tier } = await cache.lookupWithTier(locator);
    if (value !== null) {
      res.set("X-Cache-Tier", tier);
      res.json(JSON.parse(value));
      return;
    }

    const product = await ProductModel.findById(req.params.id).lean();
    if (!product) {
      res.set("X-Cache-Tier", "db");
      res.status(404).json({ error: "not found" });
      return;
    }

    await cache.store(locator, JSON.stringify(product), { warmLocalTier: true });
    res.set("X-Cache-Tier", "db");
    res.json(product);
  }));

  app.put("/products/:id", asyncHandler(async (req, res) => {
    // no manual cache.evict() call here - findByIdAndUpdate is query
    // middleware, so the plugin's own post hook already handles it
    const product = await ProductModel.findByIdAndUpdate(req.params.id, req.body, { new: true }).lean();
    if (!product) {
      res.status(404).json({ error: "not found" });
      return;
    }
    res.set("X-Cache-Tier", "db");
    res.json(product);
  }));

  app.delete("/products/:id", asyncHandler(async (req, res) => {
    const product = await ProductModel.findByIdAndDelete(req.params.id).lean();
    if (!product) {
      res.status(404).json({ error: "not found" });
      return;
    }
    res.status(204).end();
  }));

  // one place to render errors instead of every route doing it. CastError
  // (bad :id) is the likely one in practice - that's the client's fault, 400
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const error = err as { name?: string; message?: string };
    if (error?.name === "CastError" || error?.name === "ValidationError") {
      res.status(400).json({ error: error.message ?? "invalid request" });
      return;
    }
    console.error("[demo-app] unhandled request error", err);
    res.status(500).json({ error: "internal error" });
  });

  return app;
}

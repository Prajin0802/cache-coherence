import type { CacheLocator } from "cache-coherence";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { cache } from "./cache.js";
import { ProductModel } from "./Product.js";

function locatorFor(id: string): CacheLocator {
  return { scope: "products", id };
}

// Express 4 does not forward a rejected promise (or a synchronous throw
// inside an async handler) to error-handling middleware on its own - it
// becomes an uncaught exception that crashes the process. Every handler
// below is async and can throw (most obviously: an :id that isn't a valid
// ObjectId, which Mongoose rejects with a CastError), so each is wrapped
// to funnel that into next(err) instead.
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
    // req.params.id is always present when this route matched - the ":id"
    // segment is required by the route pattern itself - but the wrapping
    // asyncHandler's generic Request type loses Express's own route-string
    // param inference, so noUncheckedIndexedAccess sees `string | undefined`.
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
    // findByIdAndUpdate is query middleware — the plugin's post hook fires
    // here and evicts+announces the corresponding cache entry automatically.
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

  // Centralized so every route above can just throw/reject instead of each
  // having to know how to render an error. A bad :id (not a valid ObjectId)
  // is by far the most likely trigger - Mongoose surfaces that as a
  // CastError, which isn't a server bug, so it gets 400 instead of 500.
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

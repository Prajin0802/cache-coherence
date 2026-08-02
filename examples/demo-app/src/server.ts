import type { CacheLocator } from "cache-coherence";
import express, { type Express } from "express";
import { cache } from "./cache.js";
import { ProductModel } from "./Product.js";

function locatorFor(id: string): CacheLocator {
  return { scope: "products", id };
}

export function createServer(): Express {
  const app = express();
  app.use(express.json());

  app.get("/products", async (_req, res) => {
    const products = await ProductModel.find().lean();
    res.set("X-Cache-Tier", "db");
    res.json(products);
  });

  app.post("/products", async (req, res) => {
    const product = await ProductModel.create(req.body);
    res.set("X-Cache-Tier", "db");
    res.status(201).json(product);
  });

  app.get("/products/:id", async (req, res) => {
    const locator = locatorFor(req.params.id);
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
  });

  app.put("/products/:id", async (req, res) => {
    // findByIdAndUpdate is query middleware — the plugin's post hook fires
    // here and evicts+announces the corresponding cache entry automatically.
    const product = await ProductModel.findByIdAndUpdate(req.params.id, req.body, { new: true }).lean();
    if (!product) {
      res.status(404).json({ error: "not found" });
      return;
    }
    res.set("X-Cache-Tier", "db");
    res.json(product);
  });

  app.delete("/products/:id", async (req, res) => {
    const product = await ProductModel.findByIdAndDelete(req.params.id).lean();
    if (!product) {
      res.status(404).json({ error: "not found" });
      return;
    }
    res.status(204).end();
  });

  return app;
}

import { attachCacheCoherence } from "cache-coherence";
import mongoose, { Schema } from "mongoose";
import { cache } from "./cache.js";

export interface Product {
  _id: string;
  name: string;
  price: number;
  stock: number;
  updated_at: Date;
}

const ProductSchema = new Schema<Product>(
  {
    name: { type: String, required: true },
    price: { type: Number, required: true },
    stock: { type: Number, required: true },
  },
  {
    collection: "products",
    // Mongoose applies this to findOneAndUpdate/updateOne/updateMany too
    // (via $currentDate), not just save() — matters here because those are
    // exactly the ops most likely to be issued as raw, non-Mongoose writes.
    timestamps: { createdAt: false, updatedAt: "updated_at" },
  }
);

attachCacheCoherence(ProductSchema, {
  cache,
  announceOnInvalidate: true,
  onUnresolvedId: (info) => {
    console.warn(`[demo-app] could not resolve a document id for "${info.operation}" on "${info.collectionName}"`, info.filter);
  },
});

export const ProductModel = mongoose.model<Product>("Product", ProductSchema);

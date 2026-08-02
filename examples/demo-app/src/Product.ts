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
    // this also applies to updateOne/findOneAndUpdate via $currentDate, not
    // just save() - worth noting since those are the ops most likely to
    // show up as raw, non-Mongoose writes in the demo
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

#!/usr/bin/env node
// Writes directly against the "products" collection through the native
// MongoDB driver — no Mongoose, no app model, none of this app's own
// cache-coherence hooks in the call path at all. This is the write shape
// the in-process plugin structurally cannot see; only the watcher's
// change stream (running as its own process, reading the oplog) catches it.
// That's the entire point of the demo: run this with the watcher stopped,
// then with it running, and compare.

import { MongoClient, ObjectId } from "mongodb";

const uri = process.env.MONGO_URI ?? "mongodb://localhost:27017/inventory-demo?replicaSet=rs0";
const productId = process.argv[2];
const newStock = Number(process.argv[3] ?? Math.floor(Math.random() * 1000));

if (!productId) {
  console.error("usage: node scripts/raw-write.js <productId> [newStock]");
  process.exit(1);
}

const client = new MongoClient(uri);
await client.connect();

try {
  const result = await client
    .db()
    .collection("products")
    .updateOne({ _id: new ObjectId(productId) }, { $set: { stock: newStock, updated_at: new Date() } });

  if (result.matchedCount === 0) {
    console.error(`no product found with _id ${productId}`);
    process.exit(1);
  }

  console.log(`raw write: product ${productId} stock -> ${newStock} (bypassed Mongoose entirely)`);
} finally {
  await client.close();
}

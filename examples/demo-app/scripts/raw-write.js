#!/usr/bin/env node
// Writes directly against the "products" collection through the native
// MongoDB driver — no Mongoose, no app model, none of this app's own
// cache-coherence hooks in the call path at all. This is the write shape
// the in-process plugin structurally cannot see; only the watcher's
// change stream (running as its own process, reading the oplog) catches it.
// That's the entire point of the demo: run this with the watcher stopped,
// then with it running, and compare.

import { MongoClient, ObjectId } from "mongodb";

// directConnection, not replicaSet=rs0: this script runs on the host, and
// the replica set was initiated with member host "mongo:27017" (docker
// compose's internal service DNS) — a replicaSet-aware connection string
// does SDAM discovery, learns that hostname, and then fails to resolve it
// from outside the docker network. A direct connection to the single node
// skips discovery entirely and works from the host as documented.
const uri = process.env.MONGO_URI ?? "mongodb://localhost:27017/inventory-demo?directConnection=true";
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

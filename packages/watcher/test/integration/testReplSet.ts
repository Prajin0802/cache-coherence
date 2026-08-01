import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MongoBinary } from "mongodb-memory-server-core";
import { MongoClient } from "mongodb";

export interface TestReplSet {
  uri: string;
  stop(): Promise<void>;
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : undefined;
      server.close(() => (port ? resolve(port) : reject(new Error("could not allocate a free port"))));
    });
    server.on("error", reject);
  });
}

/**
 * A single-node Mongo replica set for change-stream integration tests.
 *
 * Bypasses `MongoMemoryReplSet`'s own orchestration on purpose: in this
 * environment its primary-election detection (which watches mongod's log
 * output for a specific line) never resolves against the MongoDB 6.0.14
 * binary it downloads, hanging indefinitely with no timeout firing. Driving
 * mongod directly — spawn, `replSetInitiate`, poll `hello` for
 * `isWritablePrimary` — is the same sequence verified to work in under two
 * seconds by hand, so that's what this does instead. `MongoBinary` is still
 * reused for binary download/caching, which isn't the part that hangs.
 */
export async function startTestReplSet(): Promise<TestReplSet> {
  const binaryPath = await MongoBinary.getPath({});
  const dbPath = await mkdtemp(join(tmpdir(), "cc-watcher-mongo-"));
  const port = await findFreePort();

  const proc: ChildProcessWithoutNullStreams = spawn(binaryPath, [
    "--port",
    String(port),
    "--dbpath",
    dbPath,
    "--replSet",
    "testset",
    "--storageEngine",
    "wiredTiger",
    "--bind_ip",
    "127.0.0.1",
    "--noauth",
  ]);

  await new Promise<void>((resolve, reject) => {
    let buffer = "";
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString();
      if (buffer.includes("Waiting for connections")) {
        proc.stdout.off("data", onData);
        resolve();
      }
    };
    const onExit = (code: number | null) => reject(new Error(`mongod exited early with code ${code}`));
    proc.stdout.on("data", onData);
    proc.once("error", reject);
    proc.once("exit", onExit);
  });

  const initClient = new MongoClient(`mongodb://127.0.0.1:${port}/?directConnection=true`);
  await initClient.connect();
  await initClient.db("admin").command({
    replSetInitiate: { _id: "testset", members: [{ _id: 0, host: `127.0.0.1:${port}` }] },
  });

  const deadline = Date.now() + 30000;
  let isPrimary = false;
  while (Date.now() < deadline) {
    const hello = await initClient.db("admin").command({ hello: 1 });
    if (hello.isWritablePrimary) {
      isPrimary = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await initClient.close();
  if (!isPrimary) throw new Error("replica set never reached a writable primary within 30s");

  return {
    uri: `mongodb://127.0.0.1:${port}/?replicaSet=testset`,
    async stop() {
      proc.kill();
      await new Promise((resolve) => proc.once("exit", resolve));
      await rm(dbPath, { recursive: true, force: true });
    },
  };
}

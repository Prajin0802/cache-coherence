/** Narrow slice of a MongoDB Collection - a real driver Collection just works here, no adapter needed. */
export interface ResumeTokenCollectionLike {
  findOne(filter: { _id: string }): Promise<{ _id: string; token: unknown } | null>;
  updateOne(
    filter: { _id: string },
    update: { $set: { token: unknown } },
    options: { upsert: true }
  ): Promise<unknown>;
  deleteOne(filter: { _id: string }): Promise<unknown>;
}

export interface MongoResumeTokenStoreOptions {
  /** Persist after this many save() calls. Default 25. */
  eventThreshold?: number;
  /** ...or after this many ms, whichever comes first. Default 2000. */
  intervalMs?: number;
  /** Fake clock for tests. Default Date.now. */
  now?: () => number;
}

interface ThrottleState {
  pendingToken: unknown;
  eventsSinceLastPersist: number;
  lastPersistAt: number;
}

// Persists resume tokens so a restarted watcher picks up where it left off
// instead of from "now". Saves are throttled - writing to Mongo on every
// single event would turn this into the bottleneck - which means a crash
// can lose a small window of processed-but-unpersisted progress. Cache TTL
// is what bounds that gap from becoming a real problem.
export class MongoResumeTokenStore {
  private readonly eventThreshold: number;
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly throttle = new Map<string, ThrottleState>();

  constructor(
    private readonly collection: ResumeTokenCollectionLike,
    options: MongoResumeTokenStoreOptions = {}
  ) {
    this.eventThreshold = options.eventThreshold ?? 25;
    this.intervalMs = options.intervalMs ?? 2000;
    this.now = options.now ?? Date.now;
  }

  async load(collectionName: string): Promise<unknown | undefined> {
    const doc = await this.collection.findOne({ _id: collectionName });
    return doc?.token;
  }

  async save(collectionName: string, token: unknown): Promise<void> {
    const state = this.throttle.get(collectionName);
    if (!state) {
      await this.persist(collectionName, token);
      this.throttle.set(collectionName, { pendingToken: token, eventsSinceLastPersist: 0, lastPersistAt: this.now() });
      return;
    }

    state.pendingToken = token;
    state.eventsSinceLastPersist += 1;

    const dueByCount = state.eventsSinceLastPersist >= this.eventThreshold;
    const dueByTime = this.now() - state.lastPersistAt >= this.intervalMs;
    if (dueByCount || dueByTime) {
      await this.persist(collectionName, token);
      state.eventsSinceLastPersist = 0;
      state.lastPersistAt = this.now();
    }
  }

  /** Push whatever's pending to disk right now — call this on shutdown. */
  async flush(): Promise<void> {
    for (const [collectionName, state] of this.throttle) {
      await this.persist(collectionName, state.pendingToken);
      state.eventsSinceLastPersist = 0;
      state.lastPersistAt = this.now();
    }
  }

  /** Drops the token entirely (persisted + in-memory) — for when the oplog's rolled past it and the next watch just has to start clean from "now". */
  async clear(collectionName: string): Promise<void> {
    await this.collection.deleteOne({ _id: collectionName });
    this.throttle.delete(collectionName);
  }

  private async persist(collectionName: string, token: unknown): Promise<void> {
    await this.collection.updateOne({ _id: collectionName }, { $set: { token } }, { upsert: true });
  }
}

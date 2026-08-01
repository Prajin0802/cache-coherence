/** The subset of a MongoDB Collection this store needs — a real `mongodb` driver Collection satisfies this structurally, no adapter required. */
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
  /** Persist after this many save() calls since the last persist. Defaults to 25. */
  eventThreshold?: number;
  /** Persist after this many milliseconds since the last persist, regardless of event count. Defaults to 2000. */
  intervalMs?: number;
  /** Injectable clock for tests. Defaults to Date.now. */
  now?: () => number;
}

interface ThrottleState {
  pendingToken: unknown;
  eventsSinceLastPersist: number;
  lastPersistAt: number;
}

/**
 * Persists change-stream resume tokens to a small Mongo collection so a
 * restarted watcher resumes from where it left off instead of from "now"
 * (the reference implementation has no such persistence at all). Saves are
 * throttled — every event triggering a Mongo write would make the resume
 * token store itself a bottleneck — so a crash can still lose a small,
 * bounded window of already-processed-but-unpersisted progress; TTL on the
 * cache entries themselves is the backstop for that gap.
 */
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

  /** Forces any pending, not-yet-throttle-persisted token to disk — call on graceful shutdown. */
  async flush(): Promise<void> {
    for (const [collectionName, state] of this.throttle) {
      await this.persist(collectionName, state.pendingToken);
      state.eventsSinceLastPersist = 0;
      state.lastPersistAt = this.now();
    }
  }

  /** Drops the persisted token and in-memory throttle state — call when the oplog has rolled past it (ChangeStreamHistoryLost) so the next watch starts clean from "now". */
  async clear(collectionName: string): Promise<void> {
    await this.collection.deleteOne({ _id: collectionName });
    this.throttle.delete(collectionName);
  }

  private async persist(collectionName: string, token: unknown): Promise<void> {
    await this.collection.updateOne({ _id: collectionName }, { $set: { token } }, { upsert: true });
  }
}

import type { TwoTierCache } from "cache-coherence";
import type { MongoResumeTokenStore } from "./resumeTokenStore.js";
import type { Logger } from "./types.js";
import { silentLogger } from "./types.js";

/** The subset of the MongoDB Node driver's ChangeStream this needs. */
export interface ChangeStreamLike {
  on(event: "change", listener: (change: ChangeStreamEvent) => void): unknown;
  on(event: "error", listener: (err: unknown) => void): unknown;
  close(): Promise<void>;
}

export interface ChangeStreamEvent {
  /** Opaque resume token, persisted verbatim. We never look inside it. */
  _id: unknown;
  operationType: string;
  documentKey?: { _id?: unknown };
}

/**
 * Subset of a MongoDB Collection we actually touch. `watch()` is async on
 * purpose — a real implementation grabs a server timestamp via
 * `startAtOperationTime` before the `aggregate` call finishes, so a fresh
 * stream doesn't have a gap between "we decided to watch" and "the cursor
 * actually exists" where a write could slip through unseen.
 */
export interface WatchableCollection {
  watch(pipeline: unknown[], options: Record<string, unknown>): Promise<ChangeStreamLike>;
}

const WATCH_PIPELINE = [
  { $match: { operationType: { $in: ["update", "replace", "delete"] } } },
  { $project: { operationType: 1, documentKey: 1, ns: 1 } },
];

export interface BackoffOptions {
  baseMs?: number;
  capMs?: number;
  randomFn?: () => number;
}

/**
 * Full-jitter exponential backoff. Delay for attempt N is a random
 * fraction of min(capMs, baseMs * 2^attempt) — full jitter rather than a
 * fixed +/- percentage, so a fleet of watchers doesn't all retry on the
 * same beat after a shared outage.
 */
export function computeBackoffDelayMs(attempt: number, options: BackoffOptions = {}): number {
  const baseMs = options.baseMs ?? 500;
  const capMs = options.capMs ?? 30000;
  const randomFn = options.randomFn ?? Math.random;
  const ceiling = Math.min(capMs, baseMs * 2 ** attempt);
  return Math.round(ceiling * randomFn());
}

// Only case where retrying with the same token is pointless: the oplog
// already rolled past it. Everything else (network blip, stepdown, ...)
// just needs another attempt.
export function isNonResumableError(err: unknown): boolean {
  const e = err as { code?: number; codeName?: string; errorLabels?: string[] } | null | undefined;
  if (!e) return false;
  if (e.code === 286) return true;
  if (e.codeName === "ChangeStreamHistoryLost") return true;
  if (e.errorLabels?.includes("NonResumableChangeStreamError")) return true;
  return false;
}

export interface StartChangeStreamConsumerOptions {
  collectionName: string;
  watchable: WatchableCollection;
  cache: TwoTierCache;
  resumeTokenStore: MongoResumeTokenStore;
  /** Publish evictions so app-instance local tiers evict too. Default true. */
  broadcast?: boolean;
  logger?: Logger;
  /** Called when a persisted resume token got dropped (oplog rolled past it) — feeds resume_token_invalid_total. */
  onResumeTokenInvalid?: () => void;
  /** Swap in fake timers for tests. Defaults to the real setTimeout/clearTimeout. */
  setTimeoutFn?: (callback: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
  randomFn?: () => number;
}

export interface ChangeStreamConsumerHandle {
  close(): Promise<void>;
}

// Watches one collection for as long as the process lives, evicting the
// cache entry for every document that changes. Doesn't care how the write
// happened — raw driver, another service, a bulk updateMany the in-process
// hook couldn't resolve an id for. A change-stream event carries a real
// _id per affected document regardless.
export async function startChangeStreamConsumer(
  options: StartChangeStreamConsumerOptions
): Promise<ChangeStreamConsumerHandle> {
  const { collectionName, watchable, cache, resumeTokenStore } = options;
  const broadcast = options.broadcast ?? true;
  const logger = options.logger ?? silentLogger;
  const setTimeoutFn = options.setTimeoutFn ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimeoutFn = options.clearTimeoutFn ?? ((handle: unknown) => clearTimeout(handle as NodeJS.Timeout));
  const randomFn = options.randomFn;

  let closed = false;
  let currentStream: ChangeStreamLike | undefined;
  let pendingTimer: unknown;
  let openPromise: Promise<void> | undefined;
  let attempt = 0;
  let lastToken: unknown = await resumeTokenStore.load(collectionName);
  // "change" listeners can't be async, so handleChange() runs fire-and-forget.
  // Track each call here so close() can drain them — without this, close()
  // returns while a handler's resumeTokenStore.save() write is still
  // in-flight, and whoever called close() can go close the MongoClient
  // right out from under it.
  const pendingHandlers = new Set<Promise<void>>();

  async function handleChange(change: ChangeStreamEvent): Promise<void> {
    attempt = 0;
    lastToken = change._id;

    const id = change.documentKey?._id;
    if (id !== undefined && id !== null) {
      await cache.evict({ scope: collectionName, id: String(id) }, { announce: broadcast });
    } else {
      logger.warn(`change-stream event for "${collectionName}" had no documentKey._id`, { operationType: change.operationType });
    }

    await resumeTokenStore.save(collectionName, change._id);
  }

  async function handleError(err: unknown): Promise<void> {
    if (closed) return;
    logger.error(`change-stream error on "${collectionName}"`, { err });

    if (isNonResumableError(err)) {
      await resumeTokenStore.clear(collectionName);
      lastToken = undefined;
      attempt = 0;
      options.onResumeTokenInvalid?.();
    } else {
      attempt += 1;
    }

    const delay = computeBackoffDelayMs(attempt, { randomFn });
    pendingTimer = setTimeoutFn(() => {
      if (closed) return;
      openPromise = open();
    }, delay);
  }

  async function open(): Promise<void> {
    const watchOptions: Record<string, unknown> = { readPreference: "primary", maxAwaitTimeMS: 500 };
    if (lastToken !== undefined) watchOptions.resumeAfter = lastToken;

    const stream = await watchable.watch(WATCH_PIPELINE, watchOptions);
    currentStream = stream;
    stream.on("change", (change) => {
      const handled = handleChange(change);
      pendingHandlers.add(handled);
      handled.finally(() => pendingHandlers.delete(handled)).catch(() => {});
    });
    stream.on("error", (err) => {
      void handleError(err);
    });
  }

  openPromise = open();
  await openPromise;

  return {
    async close(): Promise<void> {
      closed = true;
      if (pendingTimer !== undefined) clearTimeoutFn(pendingTimer);
      // a reconnect might still be mid-open (waiting on its ping/aggregate)
      if (openPromise) await openPromise.catch(() => {});
      if (currentStream) await currentStream.close();
      await Promise.allSettled(pendingHandlers); // see pendingHandlers comment above
    },
  };
}

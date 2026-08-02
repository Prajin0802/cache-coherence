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
  /** The change stream's own resume token — persisted verbatim, opaque to this library. */
  _id: unknown;
  operationType: string;
  documentKey?: { _id?: unknown };
}

/**
 * The subset of a MongoDB Collection this needs. `watch()` is async so a
 * real implementation can capture a server timestamp (via `startAtOperationTime`)
 * before the underlying `aggregate` round-trip completes — the initial
 * cursor establishment isn't instant, and a fresh stream with no resume
 * token otherwise starts consuming from whatever moment that round-trip
 * happens to finish, silently missing any write issued in between.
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
 * Exponential backoff with full jitter: the delay before reconnect attempt
 * N is a random fraction of `min(capMs, baseMs * 2^attempt)`. Full jitter
 * (not just +/- a fixed percentage) avoids every watcher instance in a
 * fleet retrying in lockstep after a shared outage.
 */
export function computeBackoffDelayMs(attempt: number, options: BackoffOptions = {}): number {
  const baseMs = options.baseMs ?? 500;
  const capMs = options.capMs ?? 30000;
  const randomFn = options.randomFn ?? Math.random;
  const ceiling = Math.min(capMs, baseMs * 2 ** attempt);
  return Math.round(ceiling * randomFn());
}

/**
 * True for the one class of change-stream error persistence can't help
 * with: the oplog has rolled past the resume token entirely. Every other
 * error (network blip, primary stepdown, ...) is worth retrying with the
 * same token; this one means the token itself is dead and the only
 * correct move is to drop it and resume from "now" — a bounded staleness
 * window, with cache TTL as the backstop.
 */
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
  /** Publish evictions so app-instance local tiers evict too. Defaults to true. */
  broadcast?: boolean;
  logger?: Logger;
  /** Fires whenever the oplog has rolled past the persisted resume token and it had to be dropped — the resume_token_invalid_total signal. */
  onResumeTokenInvalid?: () => void;
  /** Injectable for tests; default global setTimeout/clearTimeout. */
  setTimeoutFn?: (callback: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
  randomFn?: () => number;
}

export interface ChangeStreamConsumerHandle {
  close(): Promise<void>;
}

/**
 * Watches one collection for the lifetime of the process, invalidating the
 * corresponding cache entry for every changed document — including ones
 * whose write never went through the app's own Mongoose model, and bulk
 * `updateMany`/`deleteMany` writes the in-process hook can't resolve to an
 * id at all (a change-stream event fires once per affected document
 * regardless of how the write was issued).
 */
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
  // handleChange() runs fire-and-forget off the stream's "change" listener
  // (a listener can't be async), so a change event that's still mid-handling
  // - most notably its resumeTokenStore.save() Mongo write - has to be
  // tracked here and drained by close(). Otherwise close() can return (and
  // the caller can go on to close the shared MongoClient) while that write
  // is still in flight, turning it into an unhandled rejection.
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
      // A reconnect's open() may still be in flight (e.g. its ping/aggregate
      // round-trip) — wait for it to settle before closing the underlying
      // connection out from under it, which would otherwise reject that
      // in-flight operation as an unhandled rejection nobody is watching.
      if (openPromise) await openPromise.catch(() => {});
      if (currentStream) await currentStream.close();
      // drain any change handler still mid-flight (in particular its
      // resumeTokenStore.save() Mongo write) before the caller can close
      // the shared MongoClient out from under it
      await Promise.allSettled(pendingHandlers);
    },
  };
}

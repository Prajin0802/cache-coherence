import type { Schema } from "mongoose";
import { resolveDocId } from "./resolveDocId.js";
import { registerCollection } from "./registry.js";
import type { TwoTierCache } from "./TwoTierCache.js";
import type { CacheLocator, Logger } from "./types.js";
import { silentLogger } from "./types.js";

const ATTACHED = Symbol.for("cache-coherence/attached");

// Every Mongoose call that can mutate or remove an existing document.
// `save` is document middleware, the rest is query middleware, so the hook
// body has to handle both `this` shapes below. updateMany/deleteMany stay
// in the list even though the hook can't get a usable _id out of them —
// keeping them means onUnresolvedId at least fires so the gap is visible,
// rather than this being silently blind to bulk ops. packages/watcher is
// what actually closes that gap.
const MUTATING_OPS = [
  "save",
  "update",
  "updateOne",
  "updateMany",
  "findOneAndUpdate",
  "replaceOne",
  "deleteOne",
  "deleteMany",
  "findOneAndDelete",
  "findOneAndRemove",
] as const;

export interface UnresolvedIdInfo {
  operation: string;
  collectionName: string;
  filter?: Record<string, unknown>;
}

export interface AttachCacheCoherenceOptions<TDoc = unknown> {
  cache: TwoTierCache;
  /** false = register with the collection registry but skip wiring hooks. */
  autoInvalidate?: boolean;
  /** Tell other process instances to drop their local copy too. */
  announceOnInvalidate?: boolean;
  /** Override the default id-keyed locator - e.g. to also evict a derived cache entry. */
  buildLocator?: (doc: Partial<TDoc> & { _id: unknown }) => CacheLocator;
  /** Fires when a mutating op couldn't be resolved to a document id. */
  onUnresolvedId?: (info: UnresolvedIdInfo) => void;
  logger?: Logger;
}

// Wires up a Mongoose schema so every mutating write evicts its own cache
// entry automatically. The point is that this becomes a property of the
// schema instead of something every call site has to remember to do.
export function attachCacheCoherence<TDoc = unknown>(
  schema: Schema<TDoc>,
  options: AttachCacheCoherenceOptions<TDoc>
): void {
  const marked = schema as unknown as Record<symbol, boolean>;
  if (marked[ATTACHED]) return;
  marked[ATTACHED] = true;

  if (options.autoInvalidate === false) return;

  const logger = options.logger ?? silentLogger;

  for (const op of MUTATING_OPS) {
    schema.post(op as never, async function (this: unknown, hookResult: unknown) {
      const collectionName = collectionNameOf(hookResult, this);
      if (!collectionName) {
        logger.warn(`cache-coherence: could not resolve a collection name for op "${op}"`);
        return;
      }

      registerCollection({
        collectionName,
        namespace: options.cache.namespace,
        cache: options.cache,
        autoInvalidateEnabled: true,
      });

      const id = resolveDocId(hookResult, this);
      if (!id) {
        options.onUnresolvedId?.({ operation: op, collectionName, filter: getFilter(this) });
        return;
      }

      const locator = options.buildLocator
        ? options.buildLocator({ _id: id, ...(hookResult as Partial<TDoc>) })
        : { scope: collectionName, id };

      await options.cache.evict(locator, { announce: !!options.announceOnInvalidate });
    });
  }
}

function collectionNameOf(hookResult: unknown, execContext: unknown): string | undefined {
  const ctx = execContext as { model?: { collection?: { name?: string } }; mongooseCollection?: { name?: string } };
  const fromModel = ctx?.model?.collection?.name;
  if (typeof fromModel === "string") return fromModel;
  const fromMongooseCollection = ctx?.mongooseCollection?.name;
  if (typeof fromMongooseCollection === "string") return fromMongooseCollection;

  const doc = hookResult as { collection?: { name?: string }; constructor?: { collection?: { name?: string } } };
  const fromDocCollection = doc?.collection?.name ?? doc?.constructor?.collection?.name;
  return typeof fromDocCollection === "string" ? fromDocCollection : undefined;
}

function getFilter(execContext: unknown): Record<string, unknown> | undefined {
  const ctx = execContext as { getFilter?: () => Record<string, unknown> };
  return ctx?.getFilter?.();
}

// Mongoose gives post hooks two different `this` shapes: document middleware
// (save) vs query middleware (updateOne, findOneAndUpdate, ...), and a
// filter-based query write might not hand back a document at all - just a
// write-result object. This is the one place that has to reconcile all of
// that, kept separate so it's testable without spinning up Mongoose.
export function resolveDocId(hookResult: unknown, execContext: unknown): string | undefined {
  const fromResult = idFieldOf(hookResult);
  if (fromResult) return fromResult;

  const fromContext = idFieldOf(execContext);
  if (fromContext) return fromContext;

  const filter = (execContext as { getFilter?: () => Record<string, unknown> } | undefined)?.getFilter?.();
  return stringifyId(filter?.["_id"]);
}

function idFieldOf(candidate: unknown): string | undefined {
  if (candidate == null || typeof candidate !== "object") return undefined;
  return stringifyId((candidate as { _id?: unknown })._id);
}

function stringifyId(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value === "string") return value;
  const asObject = value as { toString?: () => string };
  if (typeof asObject.toString !== "function") return undefined;
  const rendered = asObject.toString();
  // "[object Object]" means there was no real toString - not an id, e.g. a $in filter clause
  return rendered !== "[object Object]" ? rendered : undefined;
}

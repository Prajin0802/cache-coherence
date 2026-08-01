/**
 * Mongoose runs post hooks under two different `this` shapes depending on
 * whether the triggering call was document middleware (`save`) or query
 * middleware (`updateOne`, `findOneAndUpdate`, ...). A single hook body has
 * to reconcile both, and query middleware for a filter-based write may not
 * even receive a document back — only a write-result object. This function
 * isolates that reconciliation so it can be unit tested without booting
 * Mongoose at all.
 */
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
  // a plain object with no custom toString renders as "[object Object]" —
  // that's not an id, it's the absence of one (e.g. a $in-style filter clause)
  return rendered !== "[object Object]" ? rendered : undefined;
}

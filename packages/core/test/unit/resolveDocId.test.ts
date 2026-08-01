import { describe, expect, it } from "vitest";
import { resolveDocId } from "../../src/resolveDocId.js";

describe("resolveDocId", () => {
  it("reads the id off the hook result for document middleware (save)", () => {
    const doc = { _id: { toString: () => "doc-1" } };
    expect(resolveDocId(doc, doc)).toBe("doc-1");
  });

  it("falls back to the query context's own _id when the hook result carries no id", () => {
    const ctx = { _id: "ctx-2" };
    expect(resolveDocId(undefined, ctx)).toBe("ctx-2");
  });

  it("falls back to an _id-equality filter on findOneAndUpdate-style query middleware", () => {
    const writeResult = { acknowledged: true, modifiedCount: 1 };
    const ctx = { getFilter: () => ({ _id: "filter-3" }) };
    expect(resolveDocId(writeResult, ctx)).toBe("filter-3");
  });

  it("accepts a plain string _id, not just objects with toString", () => {
    const ctx = { getFilter: () => ({ _id: "plain-string-4" }) };
    expect(resolveDocId(undefined, ctx)).toBe("plain-string-4");
  });

  it("returns undefined for a filter-based bulk write with no _id in the filter", () => {
    const writeResult = { acknowledged: true, modifiedCount: 12 };
    const ctx = { getFilter: () => ({ category: "seasonal" }) };
    expect(resolveDocId(writeResult, ctx)).toBeUndefined();
  });

  it("does not mistake a bare object (no toString) for an id", () => {
    const ctx = { getFilter: () => ({ _id: { $in: ["a", "b"] } }) };
    expect(resolveDocId(undefined, ctx)).toBeUndefined();
  });

  it("returns undefined when nothing at all is resolvable", () => {
    expect(resolveDocId(undefined, undefined)).toBeUndefined();
  });
});

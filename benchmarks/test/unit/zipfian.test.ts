import { describe, expect, it } from "vitest";
import { ZipfianGenerator } from "../../src/zipfian.js";

describe("ZipfianGenerator", () => {
  it("only produces indices within [0, n)", () => {
    const gen = new ZipfianGenerator({ n: 1000, theta: 0.99, seed: 1 });
    for (const key of gen.nextBatch(5000)) {
      expect(key).toBeGreaterThanOrEqual(0);
      expect(key).toBeLessThan(1000);
    }
  });

  it("is deterministic for a given seed", () => {
    const a = new ZipfianGenerator({ n: 1000, theta: 0.99, seed: 7 }).nextBatch(500);
    const b = new ZipfianGenerator({ n: 1000, theta: 0.99, seed: 7 }).nextBatch(500);
    expect(a).toEqual(b);
  });

  it("skews hard toward low-rank keys under realistic theta", () => {
    const gen = new ZipfianGenerator({ n: 1000, theta: 0.99, seed: 3 });
    const counts = new Map<number, number>();
    const draws = 50_000;
    for (let i = 0; i < draws; i++) {
      const key = gen.next();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }

    const top10Count = [...counts.entries()]
      .sort((a, b) => a[0] - b[0])
      .slice(0, 10)
      .reduce((sum, [, c]) => sum + c, 0);

    // Top 10 of 1000 keys (1%) getting >35% of traffic is a strong skew signal;
    // exact fraction follows the harmonic-sum weighting of theta=0.99.
    expect(top10Count / draws).toBeGreaterThan(0.35);
  });

  it("degrades to near-uniform when theta is 0", () => {
    const gen = new ZipfianGenerator({ n: 100, theta: 0, seed: 5 });
    const counts = new Map<number, number>();
    const draws = 20_000;
    for (let i = 0; i < draws; i++) {
      const key = gen.next();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const expected = draws / 100;
    for (const count of counts.values()) {
      // Loose bound - uniform draws should stay within 3x of expected mean.
      expect(count).toBeLessThan(expected * 3);
    }
  });

  it("rejects invalid n", () => {
    expect(() => new ZipfianGenerator({ n: 0 })).toThrow(RangeError);
    expect(() => new ZipfianGenerator({ n: -5 })).toThrow(RangeError);
    expect(() => new ZipfianGenerator({ n: 1.5 })).toThrow(RangeError);
  });
});

/**
 * Zipfian key-access generator for workload simulation.
 *
 * Real read traffic skews hot: a small key subset absorbs most reads.
 * Uniform-random key picks would understate hit rate, so benchmarks
 * draw from this distribution instead (theta controls skew; higher = hotter).
 */
export interface ZipfianOptions {
  /** Number of distinct keys (population size), numbered 0..n-1. */
  n: number;
  /** Skew parameter. 0 = uniform, ~0.99-1.5 = realistic hot-key skew. */
  theta?: number;
  /** Seed for reproducible sequences. */
  seed?: number;
}

export class ZipfianGenerator {
  readonly n: number;
  readonly theta: number;

  private readonly alpha: number;
  private readonly zetaN: number;
  private readonly eta: number;
  private rngState: number;

  constructor(options: ZipfianOptions) {
    if (!Number.isInteger(options.n) || options.n <= 0) {
      throw new RangeError(`n must be a positive integer, got ${options.n}`);
    }
    const theta = options.theta ?? 0.99;
    if (theta < 0) {
      throw new RangeError(`theta must be >= 0, got ${theta}`);
    }

    this.n = options.n;
    this.theta = theta;
    this.rngState = (options.seed ?? 42) >>> 0;

    this.zetaN = zeta(this.n, theta);
    this.alpha = theta === 1 ? 0 : 1 / (1 - theta);
    this.eta =
      (1 - Math.pow(2 / this.n, 1 - theta)) / (1 - zeta(2, theta) / this.zetaN);
  }

  /** Draws the next key index in [0, n). Rank 0 is the hottest key. */
  next(): number {
    const u = this.random();
    const uz = u * this.zetaN;

    if (uz < 1) return 0;
    if (uz < 1 + Math.pow(0.5, this.theta)) return 1;

    return Math.floor(
      this.n * Math.pow(this.eta * u - this.eta + 1, this.alpha),
    );
  }

  /** Draws `count` key indices. */
  nextBatch(count: number): number[] {
    return Array.from({ length: count }, () => this.next());
  }

  private random(): number {
    // xorshift32 - deterministic, seedable, fast enough for benchmark setup.
    let x = this.rngState;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rngState = x >>> 0;
    return this.rngState / 0xffffffff;
  }
}

function zeta(n: number, theta: number): number {
  let sum = 0;
  for (let i = 1; i <= n; i++) {
    sum += 1 / Math.pow(i, theta);
  }
  return sum;
}

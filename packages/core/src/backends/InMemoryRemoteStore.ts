import type { RemoteStore } from "../types.js";

interface Entry {
  value: string;
  expiresAt: number | null;
}

/**
 * A same-process stand-in for the remote tier. Exists so the invalidation
 * logic in TwoTierCache can be unit tested at full speed with no Redis, and
 * so single-instance consumers who don't want an external dependency at all
 * have a working option (they just won't get cross-process coherence).
 */
export class InMemoryRemoteStore implements RemoteStore {
  private readonly entries = new Map<string, Entry>();

  async read(key: string): Promise<string | null> {
    return this.liveEntry(key)?.value ?? null;
  }

  async write(key: string, value: string, ttlSeconds: number, onlyIfAbsent: boolean): Promise<boolean> {
    // Mirrors an atomic `SET NX` (a single Redis round trip): checked against
    // the entry map directly, not via read(), so this never counts as a
    // caller-visible read the way a real SET NX command wouldn't either.
    if (onlyIfAbsent && this.liveEntry(key) !== undefined) return false;
    const expiresAt = ttlSeconds > 0 ? Date.now() + ttlSeconds * 1000 : null;
    this.entries.set(key, { value, expiresAt });
    return true;
  }

  private liveEntry(key: string): Entry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  async remove(key: string): Promise<void> {
    this.entries.delete(key);
  }
}

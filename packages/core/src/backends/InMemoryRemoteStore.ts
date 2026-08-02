import type { RemoteStore } from "../types.js";

interface Entry {
  value: string;
  expiresAt: number | null;
}

// Same-process stand-in for the remote tier - lets TwoTierCache's tests run
// at full speed with no Redis, and gives single-instance consumers who
// don't want an external dependency a working option (just no
// cross-process coherence, obviously).
export class InMemoryRemoteStore implements RemoteStore {
  private readonly entries = new Map<string, Entry>();

  async read(key: string): Promise<string | null> {
    return this.liveEntry(key)?.value ?? null;
  }

  async write(key: string, value: string, ttlSeconds: number, onlyIfAbsent: boolean): Promise<boolean> {
    // check the map directly, not via read() - a real SET NX doesn't count as a read either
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

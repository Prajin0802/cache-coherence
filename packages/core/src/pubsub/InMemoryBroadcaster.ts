import { EventEmitter } from "node:events";
import type { Broadcaster } from "../types.js";

/**
 * An in-process fan-out used for tests and single-process demos of the
 * broadcast path. Two TwoTierCache instances sharing one InMemoryBroadcaster
 * behave like two app instances sharing one Redis pub/sub channel.
 */
export class InMemoryBroadcaster implements Broadcaster {
  private readonly bus = new EventEmitter();

  constructor() {
    // a fan-out bus can legitimately have many listeners (one per cache instance under test)
    this.bus.setMaxListeners(100);
  }

  async listen(channel: string, onMessage: (payload: string) => void): Promise<void> {
    this.bus.on(channel, onMessage);
  }

  async announce(channel: string, payload: string): Promise<void> {
    this.bus.emit(channel, payload);
  }
}

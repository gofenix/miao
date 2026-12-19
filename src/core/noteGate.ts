import { Serial } from "./storage";

/**
 * Per-note write serialization shared by Slash / comments / vault-chat plugin writes.
 * Does not (and cannot) lock external CLI or Sync edits — those still rely on three-way merge.
 */
export class NoteGate {
  private readonly locks = new Map<string, Serial>();

  run<T>(path: string, operation: () => Promise<T>): Promise<T> {
    let serial = this.locks.get(path);
    if (!serial) {
      serial = new Serial();
      this.locks.set(path, serial);
    }
    return serial.run(operation);
  }
}

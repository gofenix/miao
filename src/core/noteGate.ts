/**
 * Per-note serialization shared by Slash / comments / vault-chat plugin writes.
 * Does not lock external CLI or Sync edits — those still rely on three-way merge.
 */
export class NoteGate {
  private readonly tails = new Map<string | object, Promise<unknown>>();

  // An open vault file keeps its identity when a title edit changes the path.
  constructor(private readonly file?: (path: string) => object | null | undefined) {}

  run<T>(path: string, operation: () => Promise<T>): Promise<T> {
    const key = this.file?.(path) ?? path;
    const previous = this.tails.get(key) ?? Promise.resolve();
    const task = previous.then(operation, operation);
    this.tails.set(key, task);
    return task.finally(() => {
      if (this.tails.get(key) === task) this.tails.delete(key);
    });
  }
}

import { PluginStorage, Serial, storageId } from "./storage";
import { uid, type CommentThread, type NoteComments } from "./types";
const INDEX = "comments-index.json";
type NoteEntry = { path: string; id: string };
const file = (id: string) => "comments/" + storageId(id) + ".json";
export class CommentStore {
  private readonly serial = new Serial();
  constructor(private readonly storage: PluginStorage) {}
  /** Always read from disk: another store instance or file sync may have changed the index. */
  private entries(): Promise<NoteEntry[]> { return this.storage.read<NoteEntry[]>(INDEX, []); }
  get(path: string): Promise<NoteComments | undefined> {
    return this.serial.run(async () => {
      const id = (await this.entries()).find(entry => entry.path === path)?.id;
      return id ? this.storage.read(file(id), undefined) : undefined;
    });
  }
  save(path: string, threads: CommentThread[]): Promise<void> {
    // Serialize before queuing so later mutations cannot reach the saved bytes.
    const serializedThreads = JSON.stringify(threads);
    return this.serial.run(async () => {
      const entries = await this.entries();
      const current = entries.find(entry => entry.path === path);
      const id = current?.id ?? uid();
      await this.storage.writeRaw(file(id), `{"id":${JSON.stringify(id)},"threads":${serializedThreads}}`);
      if (!current) await this.storage.write(INDEX, [...entries, { path, id }]);
    });
  }
  rename(oldPath: string, newPath: string): Promise<void> {
    return this.serial.run(async () => {
      let changed = false;
      const next = (await this.entries()).map(entry => {
        if (entry.path !== oldPath && !entry.path.startsWith(oldPath + "/")) return entry;
        changed = true;
        return { ...entry, path: newPath + entry.path.slice(oldPath.length) };
      });
      if (changed) await this.storage.write(INDEX, next);
    });
  }
  delete(path: string): Promise<string[]> {
    return this.serial.run(async () => {
      const entries = await this.entries();
      const matching = entries.filter(entry => entry.path === path || entry.path.startsWith(path + "/"));
      if (!matching.length) return [];
      const attachments: string[] = [];
      for (const { id } of matching) {
        const record = await this.storage.read<NoteComments | undefined>(file(id), undefined);
        for (const thread of record?.threads ?? []) {
          for (const item of thread.messages) for (const attachment of item.attachments ?? []) attachments.push(attachment.path);
        }
        await this.storage.remove(file(id));
      }
      await this.storage.write(INDEX, entries.filter(entry => !matching.includes(entry)));
      return attachments;
    });
  }
}

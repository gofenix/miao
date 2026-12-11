import { PluginStorage, Serial, storageId } from "./storage";
import { uid, type CommentThread, type NoteComments } from "./types";
const INDEX = "comments-index.json";
type NoteEntry = { path: string; id: string };
const file = (id: string) => "comments/" + storageId(id) + ".json";
export class CommentStore {
  private readonly serial = new Serial();
  constructor(private readonly storage: PluginStorage) {}
  get(path: string): Promise<NoteComments | undefined> {
    return this.serial.run(async () => {
      const entries = await this.storage.read<NoteEntry[]>(INDEX, []);
      const id = entries.find(entry => entry.path === path)?.id;
      return id ? this.storage.read(file(id), undefined) : undefined;
    });
  }
  save(path: string, threads: CommentThread[]): Promise<void> {
    const snapshot = structuredClone(threads);
    return this.serial.run(async () => {
      const entries = await this.storage.read<NoteEntry[]>(INDEX, []);
      const current = entries.find(entry => entry.path === path);
      const id = current?.id ?? uid();
      await this.storage.write(file(id), { id, threads: snapshot });
      if (!current) await this.storage.write(INDEX, [...entries, { path, id }]);
    });
  }
  rename(oldPath: string, newPath: string): Promise<void> {
    return this.serial.run(async () => {
      const entries = await this.storage.read<NoteEntry[]>(INDEX, []);
      let changed = false;
      for (const entry of entries) {
        if (entry.path === oldPath || entry.path.startsWith(oldPath + "/")) {
          entry.path = newPath + entry.path.slice(oldPath.length);
          changed = true;
        }
      }
      if (changed) await this.storage.write(INDEX, entries);
    });
  }
  delete(path: string): Promise<string[]> {
    return this.serial.run(async () => {
      const entries = await this.storage.read<NoteEntry[]>(INDEX, []);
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

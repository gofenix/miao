import type { InlineDraftStore } from "./inlineAgent";
import { historyKey, NoteHistory, type HistoryFile } from "./noteHistory";
import { PluginStorage, Serial } from "./storage";
import { uid } from "./types";

export function vaultHistory(storage: PluginStorage): NoteHistory {
  return new NoteHistory({
    read: notePath => storage.read<HistoryFile>(historyKey(notePath), { notePath, base: "", entries: [] }),
    write: (notePath, file) => storage.write(historyKey(notePath), file),
    remove: notePath => storage.remove(historyKey(notePath)),
    // A previous note may have occupied the destination. Keep its patches separate.
    archive: file => storage.write("history/archive-" + uid() + ".json", file)
  });
}

type Draft = Parameters<InlineDraftStore["save"]>[1];
const pending = "inline-drafts/pending.json";

export class PendingDrafts implements InlineDraftStore {
  private readonly io = new Serial();
  constructor(private readonly storage: PluginStorage) {}

  private read() { return this.storage.read<Record<string, Draft>>(pending, {}); }

  load() { return this.io.run(() => this.read()); }

  save(id: string, draft: Draft) {
    return this.io.run(async () => {
      const all = await this.read();
      all[id] = draft;
      await this.storage.write(pending, all);
    });
  }

  remove(id: string) {
    return this.io.run(async () => {
      const all = await this.read();
      if (!(id in all)) return;
      delete all[id];
      await this.storage.write(pending, all);
    });
  }

  rename(from: string, to: string) {
    return this.io.run(async () => {
      const all = await this.read();
      let changed = false;
      for (const row of Object.values(all)) {
        if (row.notePath !== from && !row.notePath.startsWith(from + "/")) continue;
        row.notePath = to + row.notePath.slice(from.length);
        changed = true;
      }
      if (changed) await this.storage.write(pending, all);
    });
  }

  removeNote(notePath: string) {
    return this.io.run(async () => {
      const all = await this.read();
      let changed = false;
      for (const [id, row] of Object.entries(all)) {
        if (row.notePath !== notePath && !row.notePath.startsWith(notePath + "/")) continue;
        delete all[id];
        changed = true;
      }
      if (changed) await this.storage.write(pending, all);
    });
  }
}

// Capture names immediately, before another rename can mutate the vault index.
// Obsidian may also emit child rename events. An already moved source is a no-op.
export function moveFolderHistory(history: NoteHistory, from: string, to: string, files: { path: string }[]) {
  return Promise.all(files.filter(file => file.path.startsWith(to + "/"))
    .map(file => history.rename(from + file.path.slice(to.length), file.path)));
}

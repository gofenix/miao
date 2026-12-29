import { noteTitle } from "./noteTitle";
import { PluginStorage, Serial, storageId } from "./storage";
import { chatEntry, type ChatEntry, type ChatSession } from "./types";
const INDEX = "chats/index.json";
const file = (id: string) => "chats/" + storageId(id) + ".json";
type IndexedChat = ChatEntry & { notePaths?: string[] };

function notePaths(session: ChatSession): string[] {
  const paths = new Set<string>();
  for (const msg of session.messages) {
    if (msg.retryNote) paths.add(msg.retryNote.path);
    if (msg.sourcePath) paths.add(msg.sourcePath);
    for (const edit of msg.fileUndo ?? []) if (!edit.reverted) paths.add(edit.path);
  }
  return [...paths];
}

// Move actionable references only. Keep the transcript and historical change log verbatim.
export function moveChatReferences(session: ChatSession, moved: (path: string) => string): boolean {
  let changed = false;
  const move = (ref: { path: string }) => {
    const next = moved(ref.path);
    if (next === ref.path) return false;
    ref.path = next;
    changed = true;
    return true;
  };
  for (const msg of session.messages) {
    const target = msg.retryNote;
    if (target && move(target)) target.title = noteTitle(target.path);
    if (msg.sourcePath) {
      const next = moved(msg.sourcePath);
      if (next !== msg.sourcePath) { msg.sourcePath = next; changed = true; }
    }
    for (const edit of msg.fileUndo ?? []) if (!edit.reverted) move(edit);
  }
  return changed;
}

export class ChatStore {
  private readonly serial = new Serial();
  constructor(private readonly storage: PluginStorage) {}
  /** Always read from disk: another store instance or file sync may have changed the index. */
  private entries(): Promise<IndexedChat[]> { return this.storage.read<IndexedChat[]>(INDEX, []); }
  list(): Promise<ChatEntry[]> { return this.serial.run(() => this.entries()); }
  get(id: string): Promise<ChatSession | undefined> { return this.serial.run(() => this.storage.read(file(id), undefined)); }
  save(session: ChatSession): Promise<void> {
    // Serialize before queuing so later mutations cannot reach the saved bytes.
    const { id } = session, raw = JSON.stringify(session), saved = { ...chatEntry(session), notePaths: notePaths(session) };
    return this.serial.run(async () => {
      await this.storage.writeRaw(file(id), raw);
      const entries = await this.entries();
      await this.storage.write(INDEX, [saved, ...entries.filter(entry => entry.id !== id)].sort((a, b) => b.updatedAt - a.updatedAt));
    });
  }
  // Serialize with save/delete so a queued write can never replace a newer turn.
  // Older indexes discover their references on the first rename only.
  renameNote(moved: (path: string) => string): Promise<void> {
    return this.serial.run(async () => {
      const entries = await this.entries();
      let dirty = false;
      let failure: unknown;
      for (const entry of entries) {
        if (entry.notePaths && !entry.notePaths.some(path => moved(path) !== path)) continue;
        try {
          const session = await this.storage.read<ChatSession | undefined>(file(entry.id), undefined);
          if (!session) continue;
          if (moveChatReferences(session, moved)) await this.storage.write(file(entry.id), session);
          entry.notePaths = notePaths(session);
          dirty = true;
        } catch (error) { failure ??= error; }
      }
      if (dirty) await this.storage.write(INDEX, entries);
      if (failure) throw failure;
    });
  }
  delete(id: string): Promise<string[]> {
    return this.serial.run(async () => {
      const record = await this.storage.read<ChatSession | undefined>(file(id), undefined);
      const entries = await this.entries();
      await this.storage.write(INDEX, entries.filter(entry => entry.id !== id));
      await this.storage.remove(file(id));
      return (record?.messages ?? []).flatMap(message => message.attachments?.map(attachment => attachment.path) ?? []);
    });
  }
}

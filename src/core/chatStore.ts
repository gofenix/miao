import { PluginStorage, Serial, storageId } from "./storage";
import { chatEntry, type ChatEntry, type ChatSession } from "./types";
const INDEX = "chats/index.json";
const file = (id: string) => "chats/" + storageId(id) + ".json";
export class ChatStore {
  private readonly serial = new Serial();
  constructor(private readonly storage: PluginStorage) {}
  /** Always read from disk: another store instance or file sync may have changed the index. */
  private entries(): Promise<ChatEntry[]> { return this.storage.read<ChatEntry[]>(INDEX, []); }
  list(): Promise<ChatEntry[]> { return this.serial.run(() => this.entries()); }
  get(id: string): Promise<ChatSession | undefined> { return this.serial.run(() => this.storage.read(file(id), undefined)); }
  save(session: ChatSession): Promise<void> {
    // Serialize before queuing so later mutations cannot reach the saved bytes.
    const { id } = session, raw = JSON.stringify(session), saved = chatEntry(session);
    return this.serial.run(async () => {
      await this.storage.writeRaw(file(id), raw);
      const entries = await this.entries();
      await this.storage.write(INDEX, [saved, ...entries.filter(entry => entry.id !== id)].sort((a, b) => b.updatedAt - a.updatedAt));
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

import { PluginStorage, Serial, storageId } from "./storage";
import type { ChatEntry, ChatSession } from "./types";
const INDEX = "chats/index.json";
const file = (id: string) => "chats/" + storageId(id) + ".json";
export class ChatStore {
  private readonly serial = new Serial();
  constructor(private readonly storage: PluginStorage) {}
  list(): Promise<ChatEntry[]> { return this.serial.run(() => this.storage.read<ChatEntry[]>(INDEX, [])); }
  get(id: string): Promise<ChatSession | undefined> { return this.serial.run(() => this.storage.read(file(id), undefined)); }
  save(session: ChatSession): Promise<void> {
    const snapshot = structuredClone(session);
    return this.serial.run(async () => {
      const { id, title, updatedAt } = snapshot;
      const entries = await this.storage.read<ChatEntry[]>(INDEX, []);
      await this.storage.write(file(id), snapshot);
      await this.storage.write(INDEX, [{ id, title, updatedAt }, ...entries.filter(entry => entry.id !== id)].sort((a, b) => b.updatedAt - a.updatedAt));
    });
  }
  delete(id: string): Promise<string[]> {
    return this.serial.run(async () => {
      const record = await this.storage.read<ChatSession | undefined>(file(id), undefined);
      const entries = await this.storage.read<ChatEntry[]>(INDEX, []);
      await this.storage.write(INDEX, entries.filter(entry => entry.id !== id));
      await this.storage.remove(file(id));
      return (record?.messages ?? []).flatMap(message => message.attachments?.map(attachment => attachment.path) ?? []);
    });
  }
}

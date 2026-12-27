import { tr } from "../i18n";
import type { Attachment } from "./types";
import { uid } from "./types";
export interface VaultStorage {
  exists(path: string): Promise<boolean>;
  mkdir(path: string): Promise<void>;
  read(path: string): Promise<string>;
  write(path: string, value: string): Promise<void>;
  writeBinary(path: string, value: ArrayBuffer): Promise<void>;
  remove(path: string): Promise<void>;
}
export class Serial {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(operation: () => Promise<T>): Promise<T> {
    const value = this.tail.then(operation);
    this.tail = value.catch(() => {});
    return value;
  }
}
export function storageId(id: string): string {
  if (!/^[a-z0-9-]{1,100}$/i.test(id)) throw new Error(tr("无效的存储 ID", "Invalid storage ID"));
  return id;
}
export class PluginStorage {
  constructor(readonly adapter: VaultStorage, readonly root: string) {}
  path(relative: string): string { return this.root + "/" + relative; }
  async init(): Promise<void> {
    await Promise.all(["chats", "comments", "attachments", "pi-sessions", "inline-drafts", "history"].map(async folder => {
      const path = this.path(folder);
      if (!(await this.adapter.exists(path))) await this.adapter.mkdir(path);
    }));
  }
  async read<T>(relative: string, fallback: T): Promise<T> {
    const path = this.path(relative);
    return await this.adapter.exists(path) ? JSON.parse(await this.adapter.read(path)) as T : fallback;
  }
  write(relative: string, value: unknown): Promise<void> { return this.writeRaw(relative, JSON.stringify(value)); }
  /** Write JSON the caller has already serialized. */
  writeRaw(relative: string, serialized: string): Promise<void> { return this.adapter.write(this.path(relative), serialized); }
  async remove(relative: string): Promise<void> {
    const path = this.path(relative);
    if (await this.adapter.exists(path)) await this.adapter.remove(path);
  }
  async attach(file: File): Promise<Attachment> {
    const extension = ({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" } as Record<string, string>)[file.type];
    if (!extension || file.size > 20 * 1024 * 1024) throw new Error(tr("请使用 20 MB 以内的 PNG、JPEG、WebP 或 GIF 图片。", "Choose a PNG, JPEG, WebP, or GIF image up to 20 MB."));
    const path = "attachments/" + uid() + "." + extension;
    await this.adapter.writeBinary(this.path(path), await file.arrayBuffer());
    return { path, name: file.name || tr("粘贴图片.", "Pasted image.") + extension };
  }
  async removeAttachment(path: string): Promise<void> {
    if (/^attachments\/[0-9a-f-]+\.(png|jpg|webp|gif)$/i.test(path)) await this.remove(path);
  }
}

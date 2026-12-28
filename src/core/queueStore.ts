import { isAgentKind, type RuntimeChoice } from "../runtime/runtimeSelection";
import type { PluginStorage } from "./storage";
import type { Attachment, Message, NoteContext, Range, TextAnchor } from "./types";

export type SavedQueued = {
  id: string; text: string; attachments: Attachment[]; runtime?: RuntimeChoice;
  /** Delivery was attempted and its outcome is unknown. Never restored. */
  uncertain?: true;
};
export type SavedChatQueued = SavedQueued & { chatId: string; note?: NoteContext; sourcePath?: string };
export type SavedCommentQueue = { path: string; threadId: string; items: SavedQueued[] };
export type SavedInlineQueue = {
  id: string; notePath: string; range: Range; anchor?: TextAnchor; approximate: boolean;
  prompt: string; runtime: RuntimeChoice; runtimeChoices?: Partial<Record<RuntimeChoice["agent"], Pick<RuntimeChoice, "model" | "thinking">>>;
  runtimeChoice?: RuntimeChoice; startedAt: number; messages: Message[];
  runtimeSession?: string; runtimeAgent?: RuntimeChoice["agent"];
  runtimeSessions?: Partial<Record<RuntimeChoice["agent"], { id: string; count: number; protocol?: number }>>;
  sessionProtocol?: number;
  items: SavedQueued[];
};

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;

export function savedRuntime(value: unknown): RuntimeChoice | undefined {
  if (!record(value) || !isAgentKind(value.agent) || typeof value.model !== "string" || typeof value.thinking !== "string") return;
  return { agent: value.agent, model: value.model, thinking: value.thinking };
}

export function savedAttachments(value: unknown): Attachment[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap(file => {
    if (!record(file) || typeof file.path !== "string" || !/^attachments\/[0-9a-f-]+\.(png|jpg|webp|gif)$/i.test(file.path) || seen.has(file.path)) return [];
    seen.add(file.path);
    return [{ path: file.path, name: typeof file.name === "string" ? file.name : file.path }];
  });
}

export function savedRange(value: unknown): Range | undefined {
  if (!record(value) || !Number.isSafeInteger(value.from) || !Number.isSafeInteger(value.to)) return;
  const from = value.from as number, to = value.to as number;
  return from >= 0 && to >= from ? { from, to } : undefined;
}

export function savedAnchor(value: unknown): TextAnchor | undefined {
  if (!record(value) || typeof value.quote !== "string" || typeof value.prefix !== "string" ||
      typeof value.suffix !== "string" || !Number.isSafeInteger(value.offsetHint)) return;
  return {
    quote: value.quote, prefix: value.prefix, suffix: value.suffix, offsetHint: value.offsetHint as number,
    status: value.status === "updatedByAgent" || value.status === "ambiguous" || value.status === "orphaned" ? value.status : "anchored",
    ...(typeof value.updatedQuote === "string" ? { updatedQuote: value.updatedQuote } : {}),
    ...(value.target === "body" || value.target === "title" || value.target === "document" ? { target: value.target } : {})
  };
}

export function savedNote(value: unknown): NoteContext | undefined {
  if (!record(value) || !text(value.path)) return;
  const range = savedRange(value.location);
  const digest = record(value.location) && text(value.location.digest) ? value.location.digest : undefined;
  return { path: value.path, title: typeof value.title === "string" ? value.title : value.path,
    ...(range && digest ? { location: { ...range, digest } } : {}) };
}

export function savedQueued(value: unknown): SavedQueued | undefined {
  if (!record(value) || !text(value.id) || typeof value.text !== "string") return;
  const attachments = savedAttachments(value.attachments);
  if (!value.text.trim() && !attachments.length) return;
  const runtime = savedRuntime(value.runtime);
  if (value.runtime !== undefined && !runtime) return;
  return { id: value.id, text: value.text, attachments, ...(runtime ? { runtime } : {}), ...(value.uncertain ? { uncertain: true as const } : {}) };
}

export function savedRows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(record) : [];
}

export function snapshotQueued(item: { id: string; text: string; attachments?: Attachment[]; runtime?: RuntimeChoice }, uncertain: ReadonlySet<string>): SavedQueued {
  return {
    id: item.id, text: item.text, attachments: (item.attachments ?? []).map(file => ({ ...file })),
    ...(item.runtime ? { runtime: { ...item.runtime } } : {}),
    ...(uncertain.has(item.id) ? { uncertain: true as const } : {})
  };
}

/** Keep only items that were never dispatched; release files of the rest unless the transcript owns them. */
export function restorable<T extends SavedQueued>(items: T[], messages: Message[], release: (path: string) => void): T[] {
  const sent = new Set(messages.map(entry => entry.id));
  const owned = new Set(messages.flatMap(entry => entry.attachments?.map(file => file.path) ?? []));
  const seen = new Set<string>();
  return items.filter(item => {
    if (!item.uncertain && !sent.has(item.id) && !seen.has(item.id)) { seen.add(item.id); return true; }
    if (!seen.has(item.id)) for (const file of item.attachments) if (!owned.has(file.path)) release(file.path);
    return false;
  });
}

/** Serialized, coalescing snapshot of one entry point's pending queue. */
export class QueueJournal {
  private readonly file: string;
  private latest?: string;
  private writing?: Promise<void>;
  private failure?: unknown;
  private sealed = false;
  readonly uncertain = new Set<string>();
  private stored = new Set<string>();
  /** Rows that could not be checked this run. Kept verbatim for the next restore. */
  deferred: Record<string, unknown>[] = [];

  constructor(private readonly storage: PluginStorage, name: "chat" | "comments" | "inline", private readonly report: (error: unknown) => void) {
    this.file = "inline-drafts/queue-" + name + ".json";
  }

  async load(): Promise<Record<string, unknown>[]> {
    const value = await this.storage.read<unknown>(this.file, []);
    if (!Array.isArray(value)) throw new Error("Invalid queue file: " + this.file);
    this.latest = JSON.stringify(value);
    return savedRows(value);
  }

  holds(id: string): boolean { return this.stored.has(id); }

  defer(row: Record<string, unknown>, error: unknown): void {
    this.deferred.push(row);
    this.report(error);
  }

  /** Remove deferred rows whose owner was deleted and return their files. */
  forgetDeferred(match: (row: Record<string, unknown>) => boolean): string[] {
    const gone = this.deferred.filter(match);
    if (!gone.length) return [];
    this.deferred = this.deferred.filter(row => !gone.includes(row));
    return gone.flatMap(row => [row, ...savedRows(row.items), ...savedRows(row.messages)])
      .flatMap(entry => savedAttachments(entry.attachments).map(file => file.path));
  }

  save(rows: unknown[], ids: Iterable<string>): void {
    if (this.sealed) return;
    const raw = JSON.stringify(this.deferred.length ? [...this.deferred, ...rows] : rows);
    this.stored = new Set(ids);
    for (const id of this.uncertain) if (!this.stored.has(id)) this.uncertain.delete(id);
    if (raw === this.latest && !this.failure) return;
    this.latest = raw;
    this.schedule();
  }

  private schedule(): void {
    if (this.writing) return;
    this.writing = (async () => {
      await Promise.resolve();
      let written: string | undefined;
      while (this.latest !== undefined && written !== this.latest) {
        const raw = this.latest;
        try {
          if (raw === "[]") await this.storage.remove(this.file);
          else await this.storage.writeRaw(this.file, raw);
          this.failure = undefined;
        } catch (error) {
          this.failure = error;
          this.report(error);
        }
        written = raw;
      }
      this.writing = undefined;
    })();
  }

  /** Resolve once the latest snapshot is durable. */
  async flush(): Promise<void> {
    while (this.writing) await this.writing;
    if (this.failure) {
      this.schedule();
      while (this.writing) await this.writing;
      if (this.failure) throw this.failure;
    }
  }

  /** Mark a steer as in flight before it reaches the adapter. */
  async attempt(id: string, persist: () => void): Promise<void> {
    this.uncertain.add(id);
    persist();
    try { await this.flush(); }
    catch (error) { this.uncertain.delete(id); persist(); throw error; }
  }

  seal(): void { this.sealed = true; }
}

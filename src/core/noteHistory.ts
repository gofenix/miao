import { tr } from "../i18n";
import { createHash } from "node:crypto";
import { applyHunksToLines, diffStats, hunksFromChanges, lineDiff, lines, statsFromChanges, type LineHunk } from "./lineDiff";
import { Serial } from "./storage";
import { threeWayMerge } from "./threeWayMerge";
import type { AgentKind } from "../runtime/runtimeSelection";
import { uid } from "./types";

/** Bump when request shaping changes; old native sessions are not resumed. */
export const SESSION_PROTOCOL = 1;

export type HistorySource = "comment" | "slash" | "chat" | "restore";

export type HistoryLocation = {
  from?: number;
  to?: number;
  target?: string;
};

/** Materialized view of one edit (before/after reconstructed on demand). */
export type HistoryEntry = {
  id: string;
  at: number;
  engine: AgentKind;
  prompt: string;
  source: HistorySource;
  location?: HistoryLocation;
  before: string;
  after: string;
  title?: { before: string; after: string };
};

export type HistorySummary = {
  id: string;
  at: number;
  engine: AgentKind;
  prompt: string;
  source: HistorySource;
  added: number;
  removed: number;
  location?: HistoryLocation;
};

/** On-disk incremental record: one baseline + per-task patches (no full before/after pairs). */
type StoredEntry = {
  id: string;
  at: number;
  engine: AgentKind;
  prompt: string;
  source: HistorySource;
  location?: HistoryLocation;
  title?: { before: string; after: string };
  patch: LineHunk[];
  added: number;
  removed: number;
  /** Tip→before sync when the note drifted; hidden from list. */
  bridge?: boolean;
};

export type HistoryFile = {
  notePath: string;
  base: string;
  entries: StoredEntry[];
};

export type HistoryStore = {
  read(notePath: string): Promise<HistoryFile>;
  write(notePath: string, file: HistoryFile): Promise<void>;
  remove?(notePath: string): Promise<void>;
  archive?(file: HistoryFile): Promise<void>;
};

export type RestoreResult =
  | { ok: true; text: string; entry: HistoryEntry }
  | { ok: false; conflict: true; base: string; current: string; proposed: string };

/** Short stable key — avoids base64url path blowups on long note paths. */
export function historyKey(notePath: string): string {
  const digest = createHash("sha256").update(notePath, "utf8").digest("hex").slice(0, 24);
  return "history/" + digest + ".json";
}

function emptyFile(notePath: string): HistoryFile {
  return { notePath, base: "", entries: [] };
}

// Each patch was recorded against the exact preceding tip, so its result is
// already split into lines and the next patch can apply without a rejoin.
function tipLinesAt(file: HistoryFile, index: number): string[] {
  let rows = lines(file.base);
  for (let i = 0; i < index; i++) {
    const entry = file.entries[i];
    if (entry) rows = applyHunksToLines(rows, entry.patch);
  }
  return rows;
}

function materialize(file: HistoryFile, index: number): HistoryEntry | undefined {
  const stored = file.entries[index];
  if (!stored) return undefined;
  const beforeLines = tipLinesAt(file, index);
  const before = beforeLines.join("");
  const after = applyHunksToLines(beforeLines, stored.patch).join("");
  return {
    id: stored.id,
    at: stored.at,
    engine: stored.engine,
    prompt: stored.prompt,
    source: stored.source,
    location: stored.location,
    before,
    after,
    title: stored.title
  };
}

function summary(entry: Omit<HistorySummary, "added" | "removed">, stats: { added: number; removed: number }): HistorySummary {
  return {
    id: entry.id,
    at: entry.at,
    engine: entry.engine,
    prompt: entry.prompt,
    source: entry.source,
    added: stats.added,
    removed: stats.removed,
    location: entry.location
  };
}

export function summarize(entry: HistoryEntry): HistorySummary {
  return summary(entry, diffStats(entry.before, entry.after));
}

export function showEntry(entry: HistoryEntry) {
  const diffLines = lineDiff(entry.before, entry.after);
  return { ...summary(entry, statsFromChanges(diffLines)), diffLines };
}

export class NoteHistory {
  private readonly serial = new Serial();
  constructor(private readonly store: HistoryStore) {}

  rename(from: string, to: string): Promise<void> {
    return this.serial.run(async () => {
      if (from === to) return;
      if (!this.store.remove || !this.store.archive) throw new Error(tr("历史存储不支持迁移。", "This history store does not support migration."));
      const source = await this.readFile(from);
      if (!source.entries.length) return;
      const previous = await this.readFile(to);
      if (previous.entries.length) await this.store.archive(previous);
      // A failed write must leave the original intact for recovery.
      await this.store.write(to, { ...source, notePath: to });
      await this.store.remove(from);
    });
  }

  /** One consistent snapshot for local annotation, including non-agent sync patches. */
  snapshot(notePath: string): Promise<HistoryFile> {
    return this.serial.run(() => this.readFile(notePath));
  }

  list(notePath: string): Promise<HistorySummary[]> {
    return this.serial.run(async () => {
      const file = await this.readFile(notePath);
      return file.entries.filter(entry => !entry.bridge).reverse().map(entry => summary(entry, entry));
    });
  }

  get(notePath: string, id: string): Promise<HistoryEntry | undefined> {
    return this.serial.run(async () => {
      const file = await this.readFile(notePath);
      const index = file.entries.findIndex(entry => entry.id === id && !entry.bridge);
      if (index < 0) return undefined;
      return materialize(file, index);
    });
  }

  record(
    notePath: string,
    input: Omit<HistoryEntry, "id" | "at"> & { id?: string; at?: number }
  ): Promise<HistoryEntry> {
    return this.serial.run(async () => {
      const titleChanged = !!input.title && input.title.before !== input.title.after;
      if (input.before === input.after && !titleChanged) throw new Error(tr("无正文变化，未写入历史。", "No changes to record in note history."));
      const file = await this.readFile(notePath);
      file.notePath = notePath;
      if (!file.entries.length && !file.base) file.base = input.before;
      else {
        const tip = tipLinesAt(file, file.entries.length).join("");
        if (tip !== input.before) {
          const bridge = lineDiff(tip, input.before);
          const bridgeStats = statsFromChanges(bridge);
          file.entries.push({
            id: uid(),
            at: input.at ?? Date.now(),
            engine: input.engine,
            prompt: "",
            source: input.source,
            patch: hunksFromChanges(bridge),
            added: bridgeStats.added,
            removed: bridgeStats.removed,
            bridge: true
          });
        }
      }
      const changes = lineDiff(input.before, input.after);
      const stats = statsFromChanges(changes);
      const stored: StoredEntry = {
        id: input.id ?? uid(),
        at: input.at ?? Date.now(),
        engine: input.engine,
        prompt: input.prompt,
        source: input.source,
        location: input.location,
        title: titleChanged ? input.title : undefined,
        patch: hunksFromChanges(changes),
        added: stats.added,
        removed: stats.removed
      };
      file.entries.push(stored);
      await this.store.write(notePath, file);
      return {
        id: stored.id,
        at: stored.at,
        engine: stored.engine,
        prompt: stored.prompt,
        source: stored.source,
        location: stored.location,
        before: input.before,
        after: input.after,
        title: stored.title
      };
    });
  }

  /**
   * Revert one agent edit onto the latest body: threeWayMerge(after, current, before).
   * Conflict → do not write. Does not mutate the history store — caller records after a successful land.
   */
  previewRestore(entry: HistoryEntry, current: string): RestoreResult {
    const merged = threeWayMerge(entry.after, current, entry.before);
    if (merged.kind === "conflict") {
      return { ok: false, conflict: true, base: entry.after, current, proposed: entry.before };
    }
    return {
      ok: true,
      text: merged.text,
      entry: {
        id: uid(),
        at: Date.now(),
        engine: entry.engine,
        prompt: "restore " + entry.id,
        source: "restore",
        location: entry.location,
        before: current,
        after: merged.text
      }
    };
  }

  /** Preview restore by id — never writes history (success or conflict). */
  async restore(notePath: string, id: string, current: string): Promise<RestoreResult> {
    return this.serial.run(async () => {
      const file = await this.readFile(notePath);
      const index = file.entries.findIndex(entry => entry.id === id && !entry.bridge);
      if (index < 0) throw new Error(tr("历史版本不存在：", "History entry not found: ") + id);
      const entry = materialize(file, index);
      if (!entry) throw new Error(tr("历史版本不存在：", "History entry not found: ") + id);
      return this.previewRestore(entry, current);
    });
  }

  private async readFile(notePath: string): Promise<HistoryFile> {
    const file = await this.store.read(notePath);
    if (!file || typeof file !== "object") return emptyFile(notePath);
    return {
      notePath: file.notePath || notePath,
      base: typeof file.base === "string" ? file.base : "",
      entries: Array.isArray(file.entries) ? file.entries : []
    };
  }
}

import { tr } from "../i18n";
import { createHash } from "node:crypto";
import { diffArrays } from "diff";
import type { AgentKind } from "../runtime/runtimeSelection";
import { lines } from "./lineDiff";
import { historyKey, type HistoryFile, type NoteHistory } from "./noteHistory";
import { Observable } from "./observable";
import { Serial, type PluginStorage } from "./storage";

export type Author = "me" | AgentKind;
type Owners = (Author | undefined)[];
type Rows = { rows: string[]; by: Owners };
type Change = { from: number; to: number };
type Mark = [hash: string, occurrence: number, count: number];
type State = {
  path: string;
  lastSeen: number;
  loading?: Promise<void>;
  tip?: Rows;
  marks?: Mark[];
  text?: string;
  live?: Rows;
  dirty?: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

const key = (path: string) => historyKey(path).replace("history/", "authors/");
const digests = new Map<string, string>();
function hash(text: string): string {
  const known = digests.get(text);
  if (known !== undefined) return known;
  const bytes = Buffer.from(text, "utf8");
  const digest = createHash("sha256").update(bytes).digest("hex").slice(0, 24);
  // Rows are slices that keep their whole note alive, so cache a decoded copy.
  // Very long rows (embedded data) are cheap to rehash and costly to retain.
  if (text.length <= 4096) {
    if (digests.size >= 8192) digests.clear();
    digests.set(bytes.toString("utf8"), digest);
  }
  return digest;
}
const clean = (row: string) => row.replace(/\r?\n$/, "");

// A reordered paragraph can be represented as deletion + insertion. Relink
// only exact one-to-one matches, never an arbitrary copy of repeated prose.
function moved(old: Rows, rows: (string | undefined)[], by: Owners): void {
  const index = new Map<string, number>();
  old.rows.forEach((row, i) => { index.set(row, index.has(row) ? -1 : i); });
  const counts = new Map<string, number>();
  for (const row of rows) if (row) counts.set(row, (counts.get(row) ?? 0) + 1);
  rows.forEach((row, i) => {
    if (!row || by[i] || counts.get(row) !== 1) return;
    const pos = index.get(row);
    if (pos !== undefined && pos >= 0) by[i] = old.by[pos];
  });
}

// Copy only equal lines. Most transactions change a single contiguous span, so
// the common prefix/suffix handles them without invoking a diff. On a large
// ambiguous replacement, leave the unmatched middle unattributed.
function align(old: Rows, rows: (string | undefined)[], changes: readonly Change[] = [], fallback?: Author): Owners {
  const by: Owners = Array(rows.length).fill(fallback);
  const before = old.rows;
  let start = 0, a = before.length, b = rows.length;
  const first = changes[0]?.from ?? b;
  const last = changes.at(-1)?.to ?? -1;
  while (start < first && start < a && before[start] === rows[start]) {
    by[start] = old.by[start];
    start++;
  }
  while (a > start && b > start && b - 1 > last && before[a - 1] === rows[b - 1]) by[--b] = old.by[--a];
  if (a === start || b === start || (changes.length === 1 && start === first && b === last + 1)) return by;
  const diff = diffArrays(before.slice(start, a), rows.slice(start, b), { maxEditLength: 96, timeout: 8 });
  let left = start, right = start;
  for (const part of diff ?? []) {
    if (part.added) right += part.count;
    else if (part.removed) left += part.count;
    else for (let i = 0; i < part.count; i++) by[right++] = old.by[left++];
  }
  if (!fallback && !changes.length) moved(old, rows, by);
  return by;
}

function replay(file: HistoryFile): Rows {
  const rows = lines(file.base).map(clean);
  let tip: Rows = { rows, by: Array(rows.length).fill(undefined) };
  for (const entry of file.entries) {
    if (!Array.isArray(entry?.patch)) throw new Error(tr("无效的笔记历史补丁", "Invalid note history patch"));
    if (!entry.patch.length) continue;
    const next: Rows = { rows: [], by: [] };
    let cursor = 0;
    const unchanged = (end: number) => {
      while (cursor < end) {
        next.rows.push(tip.rows[cursor]!);
        next.by.push(tip.by[cursor++]);
      }
    };
    for (const { from, to, lines: added } of entry.patch) {
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < cursor || to < from ||
          to > tip.rows.length || !Array.isArray(added) || added.some(line => typeof line !== "string"))
        throw new Error(tr("无效的笔记历史行范围", "Invalid line range in note history"));
      unchanged(from);
      const owner = entry.bridge || entry.source === "restore" ? undefined : entry.engine;
      // Adding a final newline or converting CRLF does not change authorship.
      const inserted = added.map(clean);
      const retained = from === to ? undefined :
        align({ rows: tip.rows.slice(from, to), by: tip.by.slice(from, to) }, inserted, [], owner);
      for (let i = 0; i < inserted.length; i++) {
        next.rows.push(inserted[i]!);
        next.by.push(retained ? retained[i] : owner);
      }
      cursor = to;
    }
    unchanged(tip.rows.length);
    if (entry.bridge) moved(tip, next.rows, next.by);
    tip = next;
  }
  return tip;
}

// Store only fingerprints of locally edited rows. Occurrence counts keep a
// duplicate from inheriting its neighbour's author after an ambiguous deletion.
function marksOf({ rows, by }: Rows): Mark[] {
  const counts = new Map<string, number>();
  const marks: Mark[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const n = counts.get(row) ?? 0;
    counts.set(row, n + 1);
    if (by[i] === "me" && row.trim()) marks.push([row, n, 0]);
  }
  return marks.map(([row, n]) => [hash(row), n, counts.get(row)!]);
}

function restore(marks: Mark[], { rows, by }: Rows): void {
  if (!marks.length) return;
  const positions = new Map<string, number[]>();
  for (const [digest] of marks) positions.set(digest, []);
  rows.forEach((row, index) => { if (row.trim()) positions.get(hash(row))?.push(index); });
  for (const [digest, n, count] of marks) {
    const matches = positions.get(digest);
    if (matches?.length === count && matches[n] !== undefined) by[matches[n]] = "me";
  }
}

export class Authorship extends Observable {
  private readonly cache = new Map<string, State>();
  private readonly io = new Serial();
  private closed = false;

  constructor(private readonly history: NoteHistory, private readonly storage: PluginStorage,
    private readonly report: (error: unknown) => void) { super(); }

  private state(path: string): State {
    const now = Date.now();
    const state = this.cache.get(path) ?? { path, lastSeen: now };
    state.lastSeen = now;
    this.cache.set(path, state);
    // A refresh can synchronously read all open panes. Never evict a live
    // sibling in that pass, even when more than eight panes are visible.
    if (this.cache.size > 8) {
      for (const [old, entry] of this.cache) {
        if (!entry.dirty && now - entry.lastSeen > 60_000) this.cache.delete(old);
      }
    }
    return state;
  }

  load(path: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    const state = this.state(path);
    if (!state.loading) this.refresh(state);
    return state.loading!;
  }

  private refresh(state: State): void {
    const path = state.path;
    const saved = state.tip ? Promise.resolve(state.marks) :
      this.io.run(() => this.storage.read<Mark[]>(key(path), []));
    const loading = Promise.all([this.history.snapshot(path), saved]).then(([file, marks]) => {
      if (state.loading !== loading || this.cache.get(state.path) !== state) return;
      state.tip = replay(file);
      state.marks = marks;
      if (state.live) this.project(state, state.live);
      if (!this.closed) this.publish();
    }).catch(this.report);
    state.loading = loading;
  }

  private project(state: State, live: Rows): void {
    if (state.marks) {
      restore(state.marks, live);
      delete state.marks;
    }
    // Reserve known personal rows before matching repeated agent paragraphs.
    const rows = live.by.includes("me") ? live.rows.map((row, i) => live.by[i] === "me" ? undefined : row) : live.rows;
    const by = align(state.tip!, rows);
    live.by.forEach((owner, i) => { if (owner === "me") by[i] = owner; });
    live.by = by;
  }

  private sync(state: State, text: string, changes?: readonly Change[]): Rows {
    if (state.text === text && state.live) return state.live;
    const rows = text.split(/\r\n?|\n/);
    const prior = state.live;
    const live = { rows, by: prior ? align(prior, rows, changes) : Array<Author | undefined>(rows.length).fill(undefined) };
    if (state.tip && (!prior || !changes)) this.project(state, live);
    // A second pane can still render the previous revision while the editor
    // is saving. Never persist that read-only projection over pending edits.
    if (state.dirty && !changes) return live;
    state.text = text;
    return state.live = live;
  }

  authors(path: string, text: string): readonly (Author | undefined)[] {
    const state = this.state(path);
    if (!state.loading) void this.load(path);
    return this.sync(state, text).by;
  }

  edited(path: string, text: string, changes: readonly Change[]): void {
    if (this.closed) return;
    const state = this.state(path);
    if (!state.loading) void this.load(path);
    const live = this.sync(state, text, changes);
    for (const { from, to } of changes) live.by.fill("me", Math.max(0, from), to + 1);
    this.schedule(state);
    this.publish();
  }

  recorded(path: string): void {
    const state = this.cache.get(path);
    if (state && !this.closed) this.refresh(state);
  }

  private schedule(state: State): void {
    state.dirty = true;
    clearTimeout(state.timer);
    state.timer = setTimeout(() => void this.flush(state), 500);
  }

  private async flush(state: State): Promise<void> {
    clearTimeout(state.timer);
    if (!state.dirty) return;
    await state.loading;
    if (!state.dirty || !state.live || this.cache.get(state.path) !== state) return;
    state.dirty = false;
    const file = key(state.path);
    const marks = marksOf(state.live);
    await this.io.run(async () => {
      if (!marks.length) return this.storage.remove(file);
      const dir = this.storage.path("authors");
      if (!await this.storage.adapter.exists(dir)) await this.storage.adapter.mkdir(dir);
      await this.storage.write(file, marks);
    }).catch(this.report);
  }

  rename(from: string, to: string): Promise<void> {
    if (from === to) return Promise.resolve();
    const state = this.cache.get(from);
    if (state) {
      this.cache.delete(from);
      state.path = to;
      this.cache.set(to, state);
    }
    return this.io.run(async () => {
      const marks = await this.storage.read<Mark[] | null>(key(from), null);
      if (!marks) return;
      await this.storage.write(key(to), marks);
      await this.storage.remove(key(from));
    }).catch(this.report);
  }

  remove(path: string): Promise<void> {
    clearTimeout(this.cache.get(path)?.timer);
    this.cache.delete(path);
    return this.io.run(() => this.storage.remove(key(path))).catch(this.report);
  }

  async dispose(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.cache.values()].map(state => this.flush(state)));
    this.cache.clear();
    await this.io.run(async () => {});
  }
}

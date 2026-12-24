import { relocateRange } from "./relocateRange";
import { mapBlock } from "./inlineBlock";
import { editsWithOffsets } from "./lineDiff";
import { Observable } from "./observable";
import { mapRangeThrough, type TextChange } from "./positionMap";
import type { Range } from "./types";
import type { AgentKind } from "../runtime/runtimeSelection";

export type AppliedEditSource = "slash" | "comment" | "chat";

export type AppliedEditPhase = "flash" | "ready";

export type AppliedEditActions = {
  viewProcess?: () => void;
  undo?: () => void | Promise<void>;
  continueAdjust: () => void;
};

/** One successful agent write, painted as CM6 marks then hoverable after fade. */
export type AppliedEdit = {
  id: string;
  notePath: string;
  agent: AgentKind;
  source: AppliedEditSource;
  /** Doc ranges in the note after apply; empty when only a title/delete-without-anchor. */
  ranges: Range[];
  origin?: { text: string; ranges: Range[] };
  /** True when there is no precise body span — tip still available via offscreen/status. */
  approximate: boolean;
  hidden?: boolean;
  author: string;
  phase: AppliedEditPhase;
  createdAt: number;
  flashUntil: number;
  actions: AppliedEditActions;
};

const FLASH_MS = 1500;
const READY_TTL_MS = 30 * 60 * 1000;

/** Map before→after agent write into ranges in the after document (multi-hunk + pure delete). */
export function changedRanges(before: string, after: string): Range[] {
  if (before === after) return [];
  // editsWithOffsets is in before-space; shift into after-space as earlier hunks apply.
  let shift = 0;
  const ranges: Range[] = [];
  for (const edit of editsWithOffsets(before, after)) {
    const from = edit.from + shift;
    const inserted = edit.text.length;
    const removed = edit.to - edit.from;
    ranges.push(inserted > 0 ? { from, to: from + inserted } : { from, to: from });
    shift += inserted - removed;
  }
  return mergeAdjacent(ranges);
}

function mergeAdjacent(ranges: Range[]): Range[] {
  if (ranges.length < 2) return ranges;
  const sorted = [...ranges].sort((a, b) => a.from - b.from || a.to - b.to);
  const out: Range[] = [];
  for (const range of sorted) {
    const last = out[out.length - 1];
    if (last && range.from <= last.to) {
      last.to = Math.max(last.to, range.to);
      continue;
    }
    out.push({ ...range });
  }
  return out;
}

function reducedMotion(): boolean {
  try {
    return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

export class AppliedEditBoard extends Observable {
  private readonly entries = new Map<string, AppliedEdit>();
  private readonly flashTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly dropTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private closed = false;

  list(notePath?: string): AppliedEdit[] {
    const all: AppliedEdit[] = [];
    for (const item of this.entries.values()) if (!notePath || item.notePath === notePath) all.push(item);
    return all.sort((a, b) => a.createdAt - b.createdAt);
  }

  get(id: string): AppliedEdit | undefined {
    return this.entries.get(id);
  }

  record(input: {
    id: string;
    notePath: string;
    agent: AgentKind;
    source: AppliedEditSource;
    hidden?: boolean;
    ranges: Range[];
    written?: string;
    author: string;
    actions: AppliedEditActions;
  }): AppliedEdit {
    if (this.closed) {
      return {
        ...input,
        approximate: !input.ranges.length,
        phase: "ready",
        createdAt: Date.now(),
        flashUntil: Date.now()
      };
    }
    const { written, ...fields } = input;
    this.clearTimers(input.id);
    const now = Date.now();
    const flashMs = reducedMotion() ? 0 : FLASH_MS;
    const entry: AppliedEdit = {
      ...fields,
      origin: written === undefined ? undefined : { text: written, ranges: input.ranges },
      approximate: !input.ranges.some(r => r.to > r.from),
      phase: flashMs > 0 ? "flash" : "ready",
      createdAt: now,
      flashUntil: now + flashMs,
      ranges: input.ranges.map(r => ({ ...r }))
    };
    this.entries.set(entry.id, entry);
    if (this.entries.size > 64) {
      const oldest = this.list().find(e => e.id !== entry.id);
      if (oldest) this.remove(oldest.id);
    }
    if (flashMs > 0) {
      this.flashTimers.set(entry.id, setTimeout(() => {
        this.flashTimers.delete(entry.id);
        const current = this.entries.get(entry.id);
        if (!current || current.phase !== "flash") return;
        this.entries.set(entry.id, { ...current, phase: "ready" });
        this.publish();
      }, flashMs));
    }
    // Slash receipts follow InlineAgent's session lifetime, including unsent drafts.
    if (entry.source !== "slash") {
      this.dropTimers.set(entry.id, setTimeout(() => this.remove(entry.id), READY_TTL_MS));
    }
    this.publish();
    return entry;
  }

  setHidden(id: string, hidden: boolean): void {
    const entry = this.entries.get(id);
    if (!entry || !!entry.hidden === hidden) return;
    this.entries.set(id, { ...entry, hidden });
    this.publish();
  }

  mapNote(notePath: string, changes: TextChange[]): void {
    if (!changes.length) return;
    let changed = false;
    for (const [id, entry] of this.entries) {
      if (entry.notePath !== notePath) continue;
      const next: Range[] = [];
      let lost = false;
      for (const range of entry.ranges) {
        if (entry.source === "slash") {
          next.push(mapBlock(range, changes));
          continue;
        }
        if (range.from === range.to) {
          // Zero-width deletion marks map as points.
          const at = mapRangeThrough({ from: range.from, to: range.from }, changes);
          if (!at) { lost = true; continue; }
          next.push({ from: at.from, to: at.from });
          continue;
        }
        const mapped = mapRangeThrough(range, changes);
        if (!mapped) { lost = true; continue; }
        next.push(mapped);
      }
      if (!next.length && entry.ranges.length) {
        this.entries.set(id, { ...entry, ranges: [], approximate: true });
        changed = true;
      } else if (lost || next.some((r, i) => r.from !== entry.ranges[i]?.from || r.to !== entry.ranges[i]?.to)) {
        this.entries.set(id, { ...entry, ranges: next, approximate: !next.some(r => r.to > r.from) });
        changed = true;
      }
    }
    if (changed) this.publish();
  }

  // Only on editor attachment or file switches. Normal typing uses CM changes.
  reattach(notePath: string, current: string): void {
    let changed = false;
    for (const entry of this.list(notePath)) {
      const origin = entry.origin;
      if (!origin) continue;
      const ranges = origin.text === current ? origin.ranges : origin.ranges.flatMap(range => {
        const match = relocateRange(origin.text, current, range);
        return match ? [match] : [];
      });
      if (ranges.length === entry.ranges.length && ranges.every((r, i) =>
        r.from === entry.ranges[i]?.from && r.to === entry.ranges[i]?.to)) continue;
      this.entries.set(entry.id, { ...entry, ranges, approximate: !ranges.some(r => r.to > r.from) });
      changed = true;
    }
    if (changed) this.publish();
  }

  clearNote(notePath: string): void {
    for (const id of [...this.entries.keys()]) {
      if (this.entries.get(id)?.notePath === notePath) this.remove(id);
    }
  }

  remove(id: string): void {
    this.clearTimers(id);
    if (!this.entries.delete(id)) return;
    this.publish();
  }

  renameNote(oldPath: string, newPath: string): void {
    let changed = false;
    for (const [id, entry] of this.entries) {
      if (entry.notePath !== oldPath && !entry.notePath.startsWith(oldPath + "/")) continue;
      this.entries.set(id, {
        ...entry,
        notePath: newPath + entry.notePath.slice(oldPath.length)
      });
      changed = true;
    }
    if (changed) this.publish();
  }

  dispose(): void {
    this.closed = true;
    for (const id of [...this.entries.keys()]) this.clearTimers(id);
    this.entries.clear();
  }

  private clearTimers(id: string): void {
    clearTimeout(this.flashTimers.get(id));
    this.flashTimers.delete(id);
    clearTimeout(this.dropTimers.get(id));
    this.dropTimers.delete(id);
  }
}

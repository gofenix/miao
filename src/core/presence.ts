import { Observable } from "./observable";
import { mapPoint, mapRangeThrough, rangesOverlap, type TextChange } from "./positionMap";
import type { Range } from "./types";
import { AGENT_LABELS, type AgentKind } from "../runtime/runtimeSelection";

export type PresenceSource = "slash" | "comment" | "chat";
export type PresencePhase = "working" | "writing" | "done" | "conflict" | "stopped" | "error";

export type AgentPresence = {
  id: string;
  agent: AgentKind;
  source: PresenceSource;
  notePath: string;
  /** Precise doc range when known; omit rather than invent a cursor. */
  range?: Range;
  /** True when we only know the note, not a caret. */
  approximate: boolean;
  label: string;
  phase: PresencePhase;
  taskId: string;
  startedAt: number;
  updatedAt: number;
  fadeAt?: number;
};

export const AGENT_COLORS: Record<AgentKind, string> = {
  pi: "#2a9d8f",
  claude: "#d97706",
  codex: "#6366f1",
  agy: "#4285f4",
  opencode: "var(--text-muted)"
};

export function agentLabel(agent: AgentKind): string {
  return AGENT_LABELS[agent];
}

/**
 * Whether to paint an independent collaborator caret.
 * Slash AI already has a teal block — keep the presence entry for task status /
 * off-screen tip jump, but skip the duplicate Pi/Agent caret widget.
 * Comment / chat / floating presence still paints the caret.
 */
export function paintsPresenceCaret(
  entry: Pick<AgentPresence, "source" | "range" | "approximate">
): boolean {
  return !!entry.range && !entry.approximate && entry.source !== "slash";
}

const FADE_MS = 1600;

export class PresenceBoard extends Observable {
  private readonly entries = new Map<string, AgentPresence>();
  private fadeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private closed = false;
  private throttle?: ReturnType<typeof setTimeout>;
  private pending = false;

  list(notePath?: string): AgentPresence[] {
    const all = [...this.entries.values()].sort((a, b) => a.startedAt - b.startedAt);
    return notePath ? all.filter(item => item.notePath === notePath) : all;
  }

  get(id: string): AgentPresence | undefined {
    return this.entries.get(id);
  }

  upsert(entry: Omit<AgentPresence, "updatedAt"> & { updatedAt?: number }): void {
    if (this.closed) return;
    const previous = this.entries.get(entry.id);
    const next: AgentPresence = {
      ...previous,
      ...entry,
      approximate: entry.approximate,
      updatedAt: entry.updatedAt ?? Date.now()
    };
    this.entries.set(entry.id, next);
    if (next.phase === "done" || next.phase === "stopped") this.scheduleFade(next.id);
    else this.clearFade(next.id);
    this.queuePublish();
  }

  patch(id: string, patch: Partial<AgentPresence>): void {
    const current = this.entries.get(id);
    if (!current || this.closed) return;
    this.upsert({ ...current, ...patch });
  }

  mapNote(notePath: string, changes: TextChange[]): void {
    let changed = false;
    for (const entry of this.entries.values()) {
      if (entry.notePath !== notePath || !entry.range || entry.approximate) continue;
      // Zero-width carets use assoc=-1 (CM side:-1); ranged marks use full range mapping.
      if (entry.range.from === entry.range.to) {
        const at = mapPoint(entry.range.from, changes, -1);
        if (at !== entry.range.from) {
          this.entries.set(entry.id, { ...entry, range: { from: at, to: at }, updatedAt: Date.now() });
          changed = true;
        }
        continue;
      }
      const next = mapRangeThrough(entry.range, changes);
      if (!next) {
        this.entries.set(entry.id, { ...entry, range: undefined, approximate: true, updatedAt: Date.now() });
        changed = true;
      } else if (next.from !== entry.range.from || next.to !== entry.range.to) {
        this.entries.set(entry.id, { ...entry, range: next, updatedAt: Date.now() });
        changed = true;
      }
    }
    if (changed) this.queuePublish();
  }

  renameNote(oldPath: string, newPath: string): void {
    let changed = false;
    for (const [id, entry] of this.entries) {
      if (entry.notePath !== oldPath && !entry.notePath.startsWith(oldPath + "/")) continue;
      this.entries.set(id, {
        ...entry,
        notePath: newPath + entry.notePath.slice(oldPath.length),
        updatedAt: Date.now()
      });
      changed = true;
    }
    if (changed) this.queuePublish();
  }

  remove(id: string): void {
    this.clearFade(id);
    if (!this.entries.delete(id)) return;
    this.queuePublish();
  }

  clearTask(taskId: string): void {
    for (const id of [...this.entries.keys()]) {
      if (this.entries.get(id)?.taskId === taskId) this.remove(id);
    }
  }

  conflicts(notePath: string, range: Range, exceptId?: string): AgentPresence[] {
    return this.list(notePath).filter(item =>
      item.id !== exceptId && item.phase === "working" && item.range && rangesOverlap(item.range, range));
  }

  dispose(): void {
    this.closed = true;
    clearTimeout(this.throttle);
    for (const timer of this.fadeTimers.values()) clearTimeout(timer);
    this.fadeTimers.clear();
    this.entries.clear();
  }

  private scheduleFade(id: string): void {
    this.clearFade(id);
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.fadeAt = Date.now() + FADE_MS;
    this.fadeTimers.set(id, setTimeout(() => this.remove(id), FADE_MS));
  }

  private clearFade(id: string): void {
    clearTimeout(this.fadeTimers.get(id));
    this.fadeTimers.delete(id);
    const entry = this.entries.get(id);
    if (entry) delete entry.fadeAt;
  }

  private queuePublish(): void {
    if (this.closed) return;
    if (this.throttle) { this.pending = true; return; }
    this.publish();
    this.throttle = setTimeout(() => {
      this.throttle = undefined;
      if (this.pending) { this.pending = false; this.publish(); }
    }, 48);
  }
}

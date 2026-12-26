import { tr } from "../i18n";
import { Observable } from "./observable";
import { errorText, uid } from "./types";
import type { RuntimeChoice } from "../runtime/runtimeSelection";

export type Signal = {
  kind: "chat" | "comment" | "slash" | "watch";
  target: string; path?: string; message?: string; title: string; attention?: boolean;
};
export type Finding = Signal & { id: string; at: number; read: boolean; text?: string };
export type Origin = { kind: "chat" | "comment"; target: string };
export type WatchSpec = {
  origin?: Origin;
  sourceId?: string;
  context?: string;
  intervalHours?: number;
  paths: string[]; question: string; runtime: RuntimeChoice;
  trigger: "once" | "change" | "daily"; days: number; limit: number;
};
export type Watch = WatchSpec & {
  memory?: string; lastReply?: string; lastUpdate?: string;
  id: string; expires: number; used: number; next?: number; paused?: boolean;
  running?: boolean; reason?: string; stamp: string; digest?: string; last?: number; invalid?: boolean;
};
export type CompanionData = { watches: Watch[]; findings: Finding[] };
export type CatState = "idle" | "curious" | "writing" | "done" | "attention";
export const DONE_LINGER_MS = 3500;
const hour = 3600_000, day = 24 * hour;
const settle = 15 * 60_000;
const WATCH_CAP = 16;
type Snapshot = { digest: string; notes: { path: string; text: string }[] };
export type Observation = { reply: string | null; memory?: string };
type Host = {
  save(data: CompanionData): void;
  stamp(paths: string[]): string;
  snapshot?(paths: string[]): Promise<Snapshot>;
  run(watch: Watch, signal: AbortSignal, notes?: Snapshot["notes"]): Promise<string | Observation>;
  deliver?(watch: Watch, text: string, valid: () => boolean): Promise<string>;
  isVisible?(signal: Signal): boolean;
  report(error: unknown): void;
};

export function validScope(paths: string[]) {
  return paths.length >= 1 && paths.length <= 2 && new Set(paths).size === paths.length &&
    paths.every(p => typeof p === "string" && /\.md$/i.test(p) && !/[\\:\u0000-\u001f]/.test(p) &&
      p.split("/").every(part => part && !part.startsWith(".")));
}

function interval(w: WatchSpec) { return (w.intervalHours ?? 24) * hour; }

export function remainingChecks(w: Watch, now = Date.now()) {
  if (w.trigger === "once") return Number(w.used < w.limit && now < w.expires);
  const spacing = w.trigger === "daily" ? interval(w) : day;
  const earliest = Math.max(now, w.next ?? now, w.last == null ? now : w.last + spacing);
  const slots = Math.ceil((w.expires - earliest) / spacing);
  return Math.max(0, Math.min(w.limit - w.used, slots));
}

function summary(w: Watch) {
  return { id: w.id, question: w.question, context: w.context, trigger: w.trigger,
    intervalHours: w.intervalHours, expires: w.expires, remaining: remainingChecks(w),
    paused: !!w.paused, scheduled: !w.paused && remainingChecks(w) > 0 };
}

// Only observe vault save events for explicitly enrolled files. No editor listeners,
// idle polling, or background vault traversal. Persist the charge before launching.
export class Companion extends Observable {
  private timer?: ReturnType<typeof setTimeout>;
  private current?: { watch: Watch; controller: AbortController };
  private working = false;
  private closed = false;
  private started = false;
  private lingerUntil = 0;
  private lingerTimer?: ReturnType<typeof setTimeout>;
  private live = false;
  follow(origin: Origin, path: string, runtime: RuntimeChoice, action: import("../runtime/turnActions").CommentAction,
    sourceId?: string) {
    const watches = this.data.watches.filter(w => w.origin?.kind === origin.kind &&
      w.origin.target === origin.target && w.paths[0] === path);
    if (action.follow === "list") return watches.map(summary);
    if (action.follow === "start" || action.follow === "update") {
      if (!sourceId || typeof action.text !== "string" ||
          (action.limit !== undefined && (!Number.isSafeInteger(action.limit) || action.limit < 1)))
        throw new Error("Invalid follow-up arguments.");
    }
    if (action.follow === "stop" || action.follow === "update") {
      const w = watches.find(w => w.id === action.id);
      if (!w) throw new Error("Follow-up not found in this conversation.");
      if (action.follow === "stop") {
        this.stop(w);
        return { stopped: true };
      }
      if (w.invalid) throw new Error("The original note moved. Schedule a new follow-up.");
      const key = JSON.stringify([sourceId, action.text, action.context, action.trigger, action.intervalHours, action.days, action.limit]);
      if (w.lastUpdate === key) return summary(w);
      const now = Date.now();
      const trigger = action.trigger ?? (action.intervalHours != null ? "daily" : w.trigger);
      const next: Watch = { ...w, trigger, lastUpdate: key, running: false,
        question: action.text.trim() || w.question, context: action.context ?? w.context,
        intervalHours: trigger === "daily" ? action.intervalHours ?? w.intervalHours : undefined,
        days: action.days ?? w.days, expires: action.days == null ? w.expires : now + action.days * day,
        limit: trigger === "once" ? w.used + 1 : action.limit == null ? w.limit : w.used + action.limit };
      if (trigger !== w.trigger) delete next.digest;
      this.validate(next);
      if (trigger !== w.trigger || action.intervalHours != null || trigger === "once") {
        next.next = trigger === "change" ? undefined : trigger === "daily" && w.last ? w.last + interval(next) : now;
      }
      // Replace atomically. A late answer from the old run cannot reach the updated task.
      const index = this.data.watches.indexOf(w);
      this.data.watches[index] = next;
      try { this.host.save(this.data); }
      catch (e) { this.data.watches[index] = w; throw e; }
      if (trigger === "change" && !next.digest) this.baseline(next);
      if (this.current?.watch === w) this.current.controller.abort();
      this.publish();
      this.schedule();
      return summary(next);
    }
    if (action.follow !== "start") throw new Error("Invalid follow-up arguments.");
    const trigger = action.trigger ?? (action.intervalHours != null ? "daily" : "change");
    const spec: WatchSpec = { origin, sourceId, paths: [path], runtime, question: action.text.trim(),
      context: action.context, trigger, intervalHours: action.intervalHours,
      days: action.days ?? 3, limit: trigger === "once" ? 1 : action.limit ?? 3 };
    // Only identical calls from this message are retries. Distinct requests coexist.
    const existing = watches.find(w => w.sourceId === sourceId && w.question === spec.question &&
      w.context === spec.context && w.trigger === trigger && w.intervalHours === spec.intervalHours &&
      w.days === spec.days && w.limit === spec.limit);
    return summary(existing ?? this.create(spec));
  }
  readonly data: CompanionData;
  constructor(private host: Host, data?: CompanionData) {
    super();
    this.data = data ?? { watches: [], findings: [] };
  }
  start() {
    if (this.started || this.closed) return;
    this.started = true;
    for (const w of this.data.watches) {
      if (w.running) {
        w.running = false;
        this.block(w, tr("上次跟进被中断，没有自动重试。", "The previous check was interrupted and was not retried."));
      } else if (!w.paused && w.expires > Date.now() && w.used < w.limit) {
        try {
          if (this.host.stamp(w.paths) !== w.stamp && w.trigger === "change") this.modified(w.paths[0]!);
        } catch { w.invalid = true; this.block(w, tr("笔记已移动或删除，需要重新选择跟进范围。", "A note was moved or deleted. Choose which notes to follow again.")); }
      }
    }
    this.schedule();
  }
  get unread() { return this.data.findings.filter(f => !f.read); }
  /** Highest-priority unread finding: attention first, then newest. */
  get nextUnread(): Finding | undefined {
    return this.data.findings.find(f => !f.read && f.attention) ?? this.data.findings.find(f => !f.read);
  }
  get writing() { return this.working || !!this.current; }
  /** True for a few seconds after live work finishes, so the cat can rest. */
  get lingeringDone() { return !this.writing && Date.now() < this.lingerUntil; }
  get hasUnread() { return this.data.findings.some(f => !f.read); }
  get state(): CatState {
    if (this.writing) return "writing";
    if (this.lingeringDone) return "done";
    if (this.data.findings.some(f => !f.read && f.attention)) return "attention";
    return "idle";
  }
  busy(value: boolean) {
    if (value === this.working) return;
    const wasLive = this.writing;
    this.working = value;
    this.syncLinger(wasLive);
    this.publish();
    if (value) { clearTimeout(this.timer); this.timer = undefined; }
    else this.schedule();
  }
  private syncLinger(wasLive: boolean) {
    if (this.writing) {
      this.live = true;
      this.clearLinger();
      return;
    }
    if (wasLive || this.live) {
      this.live = false;
      this.beginLinger();
    }
  }
  private beginLinger() {
    this.lingerUntil = Date.now() + DONE_LINGER_MS;
    clearTimeout(this.lingerTimer);
    this.lingerTimer = setTimeout(() => {
      this.lingerTimer = undefined;
      if (this.closed) return;
      this.lingerUntil = 0;
      this.publish();
    }, DONE_LINGER_MS);
  }
  private clearLinger() {
    this.lingerUntil = 0;
    clearTimeout(this.lingerTimer);
    this.lingerTimer = undefined;
  }
  private persist() {
    if (this.closed) return;
    try { this.host.save(this.data); } catch (e) { this.host.report(e); }
    this.publish();
  }
  add(signal: Signal, text?: string) {
    if (this.closed) return;
    const findings = this.data.findings;
    // Each watch keeps its individual runs. Conversation history already lives at the destination.
    if (signal.kind !== "watch") this.drop(signal.kind, signal.target);
    // Evict reviewed reports first. Keep just the latest reviewed run per watch.
    if (signal.kind === "watch") {
      for (let i = findings.length - 1; i >= 0; i--) {
        const f = findings[i]!;
        if (f.read && f.kind === "watch" && f.target === signal.target) findings.splice(i, 1);
      }
    }
    findings.unshift({ ...signal, id: uid(), at: Date.now(), read: false, text });
    if (findings.length > 80) {
      let reviewed = findings.length - 1;
      while (reviewed >= 0 && !findings[reviewed]?.read) reviewed--;
      findings.splice(reviewed < 0 ? findings.length - 1 : reviewed, 1);
    }
    this.persist();
  }
  private drop(kind: Signal["kind"], target: string) {
    const a = this.data.findings;
    for (let i = a.length - 1; i >= 0; --i) if (a[i]!.kind === kind && a[i]!.target === target) a.splice(i, 1);
  }
  forget(kind: Signal["kind"], target: string) {
    this.drop(kind, target);
    if (kind === "chat" || kind === "comment") {
      const matches = (w: WatchSpec) => w.origin?.kind === kind && w.origin.target === target;
      for (const w of this.data.watches.filter(matches)) this.stop(w);
    }
    this.persist();
  }
  markRepliesRead() {
    this.data.findings = this.data.findings.filter(f => f.kind === "watch");
    this.persist();
  }
  seen(item: Finding) {
    if (item.read) return;
    item.read = true;
    if (item.kind !== "watch") this.data.findings = this.data.findings.filter(f => f !== item);
    this.persist();
  }
  seenWhere(match: (item: Finding) => boolean): boolean {
    let changed = false;
    for (let i = this.data.findings.length - 1; i >= 0; i--) {
      const item = this.data.findings[i]!;
      if (item.read || !match(item)) continue;
      item.read = true;
      if (item.kind !== "watch") this.data.findings.splice(i, 1);
      changed = true;
    }
    if (changed) this.persist();
    return changed;
  }
  private validate(spec: WatchSpec) {
    if (this.closed) throw new Error("The plugin is closed.");
    if (!validScope(spec.paths)) throw new Error("Choose one or two distinct Markdown notes.");
    if (!spec.question.trim() || spec.question.length > 1200) throw new Error("Provide a follow-up question of up to 1,200 characters.");
    if (!["pi","claude","codex"].includes(spec.runtime.agent)) throw new Error("This agent does not support read-only follow-ups.");
    if (!["change","daily","once"].includes(spec.trigger)) throw new Error("Specify a follow-up trigger.");
    if (spec.context != null && (typeof spec.context !== "string" || spec.context.length > 2000))
      throw new Error("Follow-up context is limited to 2,000 characters.");
    if (!Number.isSafeInteger(spec.days) || spec.days < 1 || !Number.isSafeInteger(Date.now() + spec.days * day)
      || !Number.isSafeInteger(spec.limit) || spec.limit < 1) throw new Error("Check the duration and number of checks.");
    if (spec.intervalHours != null && (spec.trigger !== "daily" || !Number.isSafeInteger(spec.intervalHours)
      || spec.intervalHours < 1 || !Number.isSafeInteger(Date.now() + interval(spec)))) throw new Error("Check the follow-up interval.");
  }
  private settled(w: Watch, now = Date.now()) {
    return !!w.invalid || w.expires <= now || w.used >= w.limit;
  }
  private unreadWatch(id: string) {
    return this.data.findings.some(f => !f.read && f.kind === "watch" && f.target === id);
  }
  private pruneSettled() {
    const now = Date.now();
    const drop = this.data.watches
      .filter(w => this.settled(w, now) && !this.unreadWatch(w.id))
      .sort((a, b) => (a.last ?? a.expires) - (b.last ?? b.expires));
    while (this.activeCount(now) >= WATCH_CAP && drop.length) this.cancel(drop.shift()!);
    while (this.data.watches.length >= WATCH_CAP && drop.length) this.cancel(drop.shift()!);
  }
  private activeCount(now = Date.now()) {
    return this.data.watches.filter(w => !this.settled(w, now)).length;
  }
  create(spec: WatchSpec) {
    this.validate(spec);
    this.pruneSettled();
    if (this.activeCount() >= WATCH_CAP) throw new Error("Follow-up limit reached. Stop an active follow-up first.");
    const now = Date.now();
    const w: Watch = { ...spec, paths: [...spec.paths], runtime: { ...spec.runtime },
      id: uid(), used: 0, expires: now + spec.days * day,
      stamp: this.host.stamp(spec.paths),
      next: spec.trigger === "change" ? undefined : spec.trigger === "daily" ? now + interval(spec) : now };
    this.data.watches.unshift(w);
    try { this.host.save(this.data); }
    catch (e) { this.data.watches.shift(); throw e; }
    if (w.trigger === "change") this.baseline(w);
    this.publish();
    this.schedule();
    return w;
  }
  // Never adopt a later edit as the initial version while the read is in flight.
  private baseline(w: Watch) {
    if (!this.host.snapshot) return;
    const stamp = w.stamp;
    void this.host.snapshot(w.paths).then(({digest}) => {
      if (this.closed || !this.data.watches.includes(w) || w.invalid || w.stamp !== stamp ||
          w.next != null || this.host.stamp(w.paths) !== stamp) return;
      w.digest = digest;
      this.persist();
    }).catch(() => { /* A failed read is surfaced if a check becomes due. */ });
  }
  modified(path: string) {
    const now = Date.now();
    let changed = false;
    for (const w of this.data.watches) {
      if (w.trigger !== "change" || !w.paths.includes(path) || w.paused || w.expires <= now || w.used >= w.limit) continue;
      w.next = Math.max(now + settle, w.last == null ? 0 : w.last + day);
      changed = true;
    }
    // On restart the saved file stamps recover any pending change.
    if (changed) this.schedule();
  }
  invalidate(path: string, to?: string) {
    if (!this.data.watches.length && !this.data.findings.length) return;
    const match = (p: string) => p === path || p.startsWith(path + "/");
    const remap = (p: string) => to ? to + p.slice(path.length) : p;
    let dirty = false;
    for (const w of this.data.watches) if (w.paths.some(match) && !w.invalid && (w.running || w.used < w.limit) && w.expires > Date.now()) {
      const next = w.paths.map(p => match(p) ? remap(p) : p);
      if (to && validScope(next)) {
        try {
          w.stamp = this.host.stamp(next);
          w.paths = next;
          dirty = true;
          continue;
        } catch { /* Fall through and pause if the new path cannot be read. */ }
      }
      w.invalid = true;
      this.block(w, tr("原笔记已移动或删除，需要重新安排跟进。", "The original note was moved or deleted. Schedule a new follow-up."));
    }
    for (const f of this.data.findings) if (f.path && match(f.path)) {
      dirty = true;
      if (to) f.path = to + f.path.slice(path.length);
      else if (f.kind !== "watch") f.read = true;
    }
    if (dirty) this.persist();
    this.schedule();
  }
  pause(w: Watch) {
    w.paused = true;
    if (this.current?.watch === w) this.current.controller.abort();
    this.persist();
    this.schedule();
  }
  resume(w: Watch) {
    if (w.used >= w.limit || w.expires <= Date.now() || w.running || !this.data.watches.includes(w)) return;
    if (w.invalid) throw new Error(tr("请重新安排这项跟进。", "Schedule this follow-up again."));
    const stamp = this.host.stamp(w.paths);
    w.paused = false;
    delete w.reason;
    if (w.trigger === "change") w.next = stamp === w.stamp ? undefined : Math.max(Date.now() + settle, w.last == null ? 0 : w.last + day);
    else w.next = w.trigger === "daily" && w.last ? w.last + interval(w) : Date.now();
    this.persist();
    this.schedule();
  }
  stop(w: Watch) {
    if (!this.data.findings.some(f => f.kind === "watch" && f.target === w.id)) return this.cancel(w);
    w.expires = Date.now();
    this.pause(w);
  }
  cancel(w: Watch) {
    if (this.current?.watch === w) this.current.controller.abort();
    this.data.watches = this.data.watches.filter(x => x !== w);
    this.forget("watch", w.id);
    this.schedule();
  }
  private block(w: Watch, reason: string) {
    w.reason = reason;
    w.paused = true;
    if (this.current?.watch === w) this.current.controller.abort();
    this.add({ kind: "watch", target: w.id, path: w.paths[0], title: w.question, attention: true }, reason);
  }
  private schedule() {
    clearTimeout(this.timer);
    if (!this.started || this.closed || this.working) return;
    const now = Date.now();
    let wake = Infinity;
    for (const w of this.data.watches) {
      if (w.paused || w.expires <= now || w.used >= w.limit) continue;
      wake = Math.min(wake, w.expires);
      if (!this.current && w.next != null) wake = Math.min(wake, w.next);
    }
    if (Number.isFinite(wake)) this.timer = setTimeout(() => void this.tick(), Math.min(2_147_483_647, Math.max(0, wake - now)));
  }
  private async tick() {
    const now = Date.now();
    if (this.working) { this.publish(); return; }
    const w = this.data.watches.find(t => !t.paused && t.expires > now && t.used < t.limit && t.next != null && t.next <= now);
    if (!w || this.current || this.closed) { this.publish(); this.schedule(); return; }
    const wasLive = this.writing;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), Math.min(180_000, w.expires - now));
    this.current = { watch: w, controller };
    try {
      const stamp = this.host.stamp(w.paths);
      if (w.trigger === "change" && stamp === w.stamp) { delete w.next; return; }
      let snapshot: Snapshot | undefined;
      if (w.trigger === "change" && this.host.snapshot) {
        snapshot = await this.host.snapshot(w.paths);
        if (controller.signal.aborted || this.closed || w.paused || !this.data.watches.includes(w) ||
            Date.now() >= w.expires || w.next == null || w.next > now) return;
        if (this.host.stamp(w.paths) !== stamp) { this.modified(w.paths[0]!); return; }
        if (snapshot.digest === w.digest) {
          w.stamp = stamp;
          delete w.next;
          return;
        }
        w.digest = snapshot.digest;
      }
      w.last = Date.now();
      w.next = w.trigger === "daily" ? now + interval(w) : undefined;
      w.stamp = stamp;
      w.used++;
      w.running = true;
      this.host.save(this.data);
      this.publish();
      const result = await this.host.run(w, controller.signal, snapshot?.notes);
      if (controller.signal.aborted || Date.now() >= w.expires) throw new Error(tr("这次跟进超时或已经到期。", "This follow-up timed out or expired."));
      const { reply: answer, memory } = typeof result === "string" ? { reply: result } : result;
      if (memory != null) w.memory = memory.slice(0, 2000);
      if (!answer?.trim()) return;
      const stale = this.host.stamp(w.paths) !== stamp;
      const text = (stale ? tr("跟进期间笔记有更新，以下内容基于当时的版本。\n\n", "The note changed during this check. The following is based on the earlier version.\n\n") : "") + answer;
      if (w.origin && this.host.deliver) {
        const valid = () => !controller.signal.aborted && !this.closed && this.data.watches.includes(w);
        try {
          const message = await this.host.deliver(w, text, valid);
          if (valid()) {
            w.lastReply = text.slice(0, 2000);
            const signal: Signal = { ...w.origin, message, path: w.paths[0], title: w.question };
            if (!this.host.isVisible?.(signal)) this.add(signal);
          }
        } catch {
          if (valid()) this.block(w, tr("没能发回原对话，已暂停跟进。\n\n", "Could not deliver the reply to the original conversation. Follow-up paused.\n\n") + text);
        }
      } else this.add({ kind: "watch", path: w.paths[0], target: w.id, title: w.question }, text);
    } catch (e) {
      if (!this.closed && !w.paused && this.data.watches.includes(w))
        this.block(w, controller.signal.aborted ? tr("这次跟进超时或已经到期。", "This follow-up timed out or expired.") : errorText(e));
    } finally {
      clearTimeout(timeout);
      w.running = false;
      this.current = undefined;
      this.syncLinger(wasLive);
      this.persist();
      this.schedule();
    }
  }
  dispose() {
    this.closed = true;
    clearTimeout(this.timer);
    this.clearLinger();
    this.current?.controller.abort();
  }
}

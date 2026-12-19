import type { LiveChatSegment } from "../core/types";
import type { RuntimeEvent } from "./types";
export class LiveChatTimeline {
  private segments: LiveChatSegment[] = [];
  private steps = new Map<string, { group: Extract<LiveChatSegment, { type: "tools" }>; index: number }>();
  private snapshots = new WeakMap<LiveChatSegment, LiveChatSegment>();
  private timer?: ReturnType<typeof setTimeout>;
  private prose = "";
  constructor(private readonly publish: (segments: LiveChatSegment[], text: string) => void, private readonly interval = 50) {}
  push(event: RuntimeEvent): void {
    const tail = this.segments.at(-1);
    if (event.type === "text" || event.type === "thinking") {
      if (event.type === "text") this.prose += event.delta;
      if (tail?.type === event.type) {
        tail.text += event.delta;
        this.snapshots.delete(tail);
      }
      else this.segments.push({ type: event.type, text: event.delta });
    } else if (event.type === "tool-start") {
      const step = { id: event.id, name: event.name, ...(event.server ? { server: event.server } : {}), input: event.summary, ...(event.target ? { target: event.target } : {}) };
      const group = tail?.type === "tools" ? tail : { type: "tools" as const, steps: [] };
      if (group !== tail) this.segments.push(group);
      this.steps.set(event.id, { group, index: group.steps.length });
      group.steps.push(step);
      this.snapshots.delete(group);
    } else if (event.type === "tool-end") {
      const entry = this.steps.get(event.id);
      if (entry) {
        const { group, index } = entry;
        group.steps[index] = { ...group.steps[index]!, output: event.summary, failed: event.failed, durationMs: event.durationMs };
        this.snapshots.delete(group);
      }
    } else return;
    this.timer ??= setTimeout(() => this.flush(), this.interval);
  }
  reset(): void { this.segments = []; this.steps.clear(); this.prose = ""; this.flush(); }
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    // Published steps are immutable. Reuse unchanged groups across streaming updates.
    this.publish(this.segments.map(segment => {
      let snapshot = this.snapshots.get(segment);
      if (!snapshot) {
        snapshot = segment.type === "tools" ? { type: "tools", steps: segment.steps.slice() } : { ...segment };
        this.snapshots.set(segment, snapshot);
      }
      return snapshot;
    }), this.prose);
  }
}

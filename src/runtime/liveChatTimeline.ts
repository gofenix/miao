import type { LiveChatSegment, ToolStep } from "../core/types";
import type { RuntimeEvent } from "./types";
export class LiveChatTimeline {
  private segments: LiveChatSegment[] = [];
  private steps = new Map<string, ToolStep>();
  private timer?: ReturnType<typeof setTimeout>;
  private prose = "";
  constructor(private readonly publish: (segments: LiveChatSegment[], text: string) => void, private readonly interval = 50) {}
  push(event: RuntimeEvent): void {
    const tail = this.segments.at(-1);
    if (event.type === "text" || event.type === "thinking") {
      if (event.type === "text") this.prose += event.delta;
      if (tail?.type === event.type) tail.text += event.delta;
      else this.segments.push({ type: event.type, text: event.delta });
    } else if (event.type === "tool-start") {
      const step = { id: event.id, name: event.name, input: event.summary, ...(event.target ? { target: event.target } : {}) };
      if (tail?.type === "tools") tail.steps.push(step);
      else this.segments.push({ type: "tools", steps: [step] });
      this.steps.set(event.id, step);
    } else if (event.type === "tool-end") {
      const step = this.steps.get(event.id);
      if (step) Object.assign(step, { output: event.summary, failed: event.failed, durationMs: event.durationMs });
    } else return;
    this.timer ??= setTimeout(() => this.flush(), this.interval);
  }
  reset(): void { this.segments = []; this.steps.clear(); this.prose = ""; this.flush(); }
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.publish(structuredClone(this.segments), this.prose);
  }
}

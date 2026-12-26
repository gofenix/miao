import { tr } from "../i18n";
import { runtimeFailure } from "../core/types";

const MAX_FRAME = 16 * 1024 * 1024;
export class NDJSONBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  constructor(private readonly handle: (value: Record<string, unknown>) => void, private readonly limit = MAX_FRAME) {}
  push(chunk: Buffer): void {
    let from = 0;
    while (from < chunk.length) {
      const newline = chunk.indexOf(10, from);
      const end = newline < 0 ? chunk.length : newline;
      if (end > from) {
        this.size += end - from;
        if (this.size > this.limit) throw runtimeFailure(
          tr("搭档返回的内容过长，已停止读取。", "Stopped reading because the agent’s response was too long."),
          { truncated: true }
        );
        this.chunks.push(chunk.subarray(from, end));
        if (this.chunks.length > 1024) this.chunks = [Buffer.concat(this.chunks, this.size)];
      }
      if (newline < 0) break;
      this.flush();
      from = newline + 1;
    }
  }
  flush(): void {
    const line = Buffer.concat(this.chunks, this.size).toString("utf8").trim();
    this.chunks = [];
    this.size = 0;
    if (!line) return;
    let value: unknown;
    try { value = JSON.parse(line); } catch { throw new Error(tr("搭档返回的内容不是有效数据。", "The agent returned invalid data.")); }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(tr("搭档返回的内容格式不对。", "The agent returned data in an unexpected format."));
    this.handle(value as Record<string, unknown>);
  }
}

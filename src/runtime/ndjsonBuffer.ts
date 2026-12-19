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
        if (this.size > this.limit) throw new Error("CLI frame exceeded " + (this.limit === MAX_FRAME ? "16 MiB" : this.limit + " bytes") + ".");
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
    try { value = JSON.parse(line); } catch { throw new Error("CLI stream contained invalid JSON."); }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("CLI stream frame must be a JSON object.");
    this.handle(value as Record<string, unknown>);
  }
}

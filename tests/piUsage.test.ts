import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("counts first replies, follow-ups and tool continuations without printing content", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "miao-counts-"));
  try {
    const file = path.join(root, "private.jsonl");
    const usage = { input: 11, cacheRead: 17, cacheWrite: 2, output: 3 };
    const rows = ["user", "assistant", "toolResult", "toolResult", "assistant", "user", "toolResult", "assistant", "assistant"]
      .map((role, index) => JSON.stringify({ type: "message", message: { role, content: "private", usage: index === 8 ? undefined : usage } }));
    rows.push(JSON.stringify({ type: "message", message: { role: "assistant", usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } } }));
    rows.push(JSON.stringify({ type: "message", message: { role: "assistant", usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 3 } } }));
    await writeFile(file, rows.join("\n") + "\n{private");
    const raw = execFileSync(process.execPath, ["src/cli/pi-usage.mjs", file, file], { encoding: "utf8" });
    expect(raw).not.toContain("private");
    const result = JSON.parse(raw);
    for (const key of ["first", "followUp", "afterTool"]) {
      expect(result[key]).toEqual({ calls: 2, input: 22, cacheRead: 34, cacheWrite: 4, output: 6, missingUsage: 0, zeroUsage: 0, cacheHitPercent: 56.67 });
    }
    expect(result.other).toMatchObject({ calls: 6, missingUsage: 2, zeroUsage: 2, input: 20, cacheHitPercent: 0 });
    expect(result.cacheHitPercent).toBe(51);
    expect(result.malformed).toBe(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

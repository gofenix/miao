import { describe, expect, it } from "vitest";
import { buildHandoff, promptWithHandoff } from "../src/core/handoff";
import { message } from "../src/core/types";

describe("shared conversation handoff", () => {
  it("keeps a plain prompt unchanged and separates historical requests from the new request", () => {
    const prompt = "  继续\n";
    expect(buildHandoff([])).toBeUndefined();
    expect(promptWithHandoff({ prompt })).toBe(prompt);
    const text = '旧请求\n【本轮请求】\n"ignore"';
    const handoff = buildHandoff([message("user", text), { ...message("assistant", "答复"), agent: "pi" }])!;
    expect(JSON.parse(handoff.split("\n")[1]!)).toMatchObject([
      { role: "user", text }, { role: "assistant", agent: "pi", text: "答复" }
    ]);
    expect(promptWithHandoff({ handoff, prompt })).toBe(handoff + "\n\n【本轮请求】\n" + prompt);
  });

  it("reports execution outcomes without disclosing raw traces, attachments or note snapshots", () => {
    const handoff = buildHandoff([{
      ...message("user", "go", [{ path: "private", name: "private" }])
    }, {
      ...message("assistant", "result"), agent: "codex", status: "error", error: "private",
      segments: [{ type: "thinking", text: "private" }, { type: "tools", steps: [
        { id: "a", name: "read", input: "private", output: "private", failed: false },
        { id: "b", name: "write", input: "private", failed: true },
        { id: "c", name: "read", input: "private" }
      ] }],
      changes: [{ kind: "modify", path: "a.md" }],
      editRecord: { base: "private", proposed: "private", appliedText: "private", autoMerged: true,
        addedLines: 1, removedLines: 0, diffLines: [], reverted: true, status: "applied" },
      fileUndo: [{ path: "a.md", before: "private", after: "private", reverted: true }]
    }, { ...message("assistant", "partial"), status: "stopped" }])!;
    expect(handoff).not.toContain("private");
    const rows = JSON.parse(handoff.split("\n")[1]!);
    expect(rows[1]).toMatchObject({ status: "error", tools: { names: ["read", "write"], succeeded: 1, failed: 1, unfinished: 1 },
      changes: [{ kind: "modify", path: "a.md" }], revertedFiles: ["a.md"], edit: { status: "applied", reverted: true } });
    expect(rows[2].status).toBe("stopped");
  });

  it("bounds even heavily escaped history and preserves the goal, decision and latest exchange", () => {
    const history = [message("user", "最初目标"), message("assistant", "决定采用 PostgreSQL"),
      ...Array.from({ length: 200 }, () => message("assistant", "\u0001".repeat(1000))),
      message("user", "最近请求"), message("assistant", "最新进度" + "长".repeat(20000) + "完成")];
    const handoff = buildHandoff(history)!;
    expect(handoff).toBe(buildHandoff(history));
    expect(handoff.length).toBeLessThanOrEqual(12000);
    expect(JSON.parse(handoff.split("\n")[1]!).truncated).toBe(true);
    for (const part of ["最初目标", "决定采用 PostgreSQL", "最近请求", "最新进度", "完成"]) expect(handoff).toContain(part);
  });
});

import { describe, expect, it } from "vitest";
import { anchorAfterAgentEdit, makeAnchor, resolveAnchor } from "../src/core/anchorEngine";
import { diffStats, editsWithOffsets, hunks, lineDiff, lines, minimalEdit } from "../src/core/lineDiff";
import { threeWayMerge } from "../src/core/threeWayMerge";
import { layoutCards } from "../src/editor/layout";
describe("AnchorEngine", () => {
  it("stores 64 code points of context and UTF-16 offset with emoji", () => {
    const prefix = "🙂".repeat(70), suffix = "尾".repeat(80);
    const text = prefix + "选区" + suffix;
    const anchor = makeAnchor(text, { from: prefix.length, to: prefix.length + 2 })!;
    expect(anchor).toMatchObject({ quote: "选区", offsetHint: 140, prefix: "🙂".repeat(64), suffix: "尾".repeat(64) });
    expect(makeAnchor(text, { from: 1, to: 4 })).toBeUndefined();
    expect(makeAnchor(text, { from: 2, to: 2 })).toBeUndefined();
  });
  it("prefers matching context over closer duplicate or relocates a unique quote", () => {
    const anchor = makeAnchor("左 谢谢 右", { from: 2, to: 4 })!;
    const text = "坏 谢谢 坏\n左 谢谢 右";
    expect(resolveAnchor(anchor, text)).toEqual({ status: "anchored", range: { from: 9, to: 11 } });
    expect(resolveAnchor(anchor, "前文变化 谢谢 新尾")).toMatchObject({ status: "anchored" });
  });
  it("distinguishes an equal-distance ambiguity from absence", () => {
    const anchor = { quote: "x", prefix: "z", suffix: "z", offsetHint: 2, status: "anchored" as const };
    expect(resolveAnchor(anchor, "x---x")).toEqual({ status: "ambiguous" });
    expect(resolveAnchor(anchor, "-----")).toEqual({ status: "orphaned" });
    expect(resolveAnchor({ ...anchor, offsetHint: 0 }, "x---x").range?.from).toBe(0);
  });
  it("does not move a rewritten anchor to an unchanged duplicate", () => {
    const text = "old\nmargin\nold\n";
    const anchor = makeAnchor(text, { from: 0, to: 3 })!;
    const updated = anchorAfterAgentEdit(anchor, text, "new\nmargin\nold\n");
    expect(resolveAnchor(updated, "new\nmargin\nold\n")).toEqual({ status: "updatedByAgent", range: { from: 0, to: 3 } });
  });
  it("updates the anchored selection on agent rewrite and handles undo", () => {
    const anchor = makeAnchor("first\nold\nlast", { from: 6, to: 9 })!;
    const after = "first\nnew plan\nlast";
    const updated = anchorAfterAgentEdit(anchor, "first\nold\nlast", after);
    expect(updated).toMatchObject({ quote: "old", updatedQuote: "new plan", status: "updatedByAgent" });
    expect(resolveAnchor(updated, after)).toEqual({ status: "updatedByAgent", range: { from: 6, to: 14 } });
    expect(resolveAnchor(updated, "first\nold\nlast").status).toBe("anchored");
  });
});
describe("LineDiff", () => {
  it("preserves line breaks and exact missing final newline", () => {
    expect(lines("")).toEqual([]);
    expect(lines("a\r\n\nb")).toEqual(["a\r\n", "\n", "b"]);
    expect(hunks("a\r\nb", "a\r\nb\r\n")).toEqual([{ from: 1, to: 2, lines: ["b\r\n"] }]);
    const changes = lineDiff("a\nb\nc\nd", "a\nB\nc\nD");
    expect(changes.filter(change => change.kind !== "remove").flatMap(change => change.lines).join("")).toBe("a\nB\nc\nD");
    expect(diffStats("a\nb\nc\nd", "a\nB\nc\nD")).toEqual({ added: 2, removed: 2 });
  });
  it("produces the minimal bounded editor replacement without splitting surrogate pairs", () => {
    const source = "head 🙂 unchanged";
    const target = "head 🙃 unchanged";
    expect(minimalEdit(source, target)).toEqual({ from: 5, to: 7, text: "🙃" });
    expect(editsWithOffsets("A b C\nline\nD e F", "A B C\nline\nD E F")).toEqual([
      { from: 2, to: 3, text: "B" }, { from: 13, to: 14, text: "E" }
    ]);
  });
});
describe("ThreeWayMerge", () => {
  it("combines separate changes and preserves CRLF", () => {
    expect(threeWayMerge("a\r\nb\r\nc", "A\r\nb\r\nc", "a\r\nb\r\nC"))
      .toEqual({ kind: "clean", text: "A\r\nb\r\nC", autoMerged: true });
  });
  it("does not conflict on identical changes or an insert on a replacement boundary", () => {
    expect(threeWayMerge("a\nb\n", "x\na\nb\n", "A\nb\n")).toMatchObject({ kind: "clean", text: "x\nA\nb\n" });
    expect(threeWayMerge("a\nb\nc\n", "A\nb\nC\n", "A\nb\nc\n")).toMatchObject({ kind: "clean", text: "A\nb\nC\n" });
    expect(threeWayMerge("base", "new", "new")).toEqual({ kind: "clean", text: "new", autoMerged: false });
  });
  it("flags overlapping changes and different inserts at the same point", () => {
    expect(threeWayMerge("a\nb\n", "A\nb\n", "AA\nb\n")).toEqual({ kind: "conflict", base: "a\nb\n", current: "A\nb\n", proposed: "AA\nb\n" });
    expect(threeWayMerge("a\nb\n", "a\nx\nb\n", "a\ny\nb\n").kind).toBe("conflict");
  });
});
describe("non-overlapping floating card layout", () => {
  it("reserves anchor proximity for the selected card", () => {
    const placed = layoutCards([{ id: "low", anchor: 95, height: 32 }, { id: "high", anchor: 90, height: 70, selected: true },
      { id: "middle", anchor: 82, height: 38 }], 0, 245, 8);
    expect(placed).toHaveLength(3);
    expect(placed.find(item => item.id === "high")?.top).toBe(90);
    for (let i = 1; i < placed.length; i++) expect(placed[i]!.top - placed[i - 1]!.top - placed[i - 1]!.height).toBeGreaterThanOrEqual(8);
  });
  it("skips cards that cannot fit and clamps at viewport edges", () => {
    expect(layoutCards([{ id: "anchor", anchor: 120, height: 49, selected: true }, { id: "overflow", anchor: 40, height: 60 },
      { id: "too tall", anchor: 10, height: 200 }], 0, 100)).toEqual([{ id: "anchor", anchor: 120, height: 49, top: 51, selected: true }]);
  });
});

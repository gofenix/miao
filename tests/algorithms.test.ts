import { describe, expect, it } from "vitest";
import { anchorAfterAgentEdit, insertionAnchor, makeAnchor, makeAnchorFromPlainSelection, resolveAnchor } from "../src/core/anchorEngine";
import { diffStats, editsWithOffsets, hunks, lineDiff, lines, minimalEdit } from "../src/core/lineDiff";
import { conflictRegions, resolvePrefer, threeWayMerge } from "../src/core/threeWayMerge";
import { applyLocalEdits } from "../src/editor/noteWrite";
import { cardHeightLimit, layoutBadges, layoutCards } from "../src/editor/layout";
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
  it("maps a rendered selection across formatting, links, emoji and a soft line break to its raw offsets", () => {
    const text = "# 计划\n\n前文 **马上**\n查 [文档](vault/notes.md) 和 `编号🙂` 后文";
    const anchor = makeAnchorFromPlainSelection(text, "马上 查 文档 和 编号🙂", "计划 前文 ", " 后文");
    expect(anchor).toMatchObject({ quote: "马上**\n查 [文档](vault/notes.md) 和 `编号🙂", offsetHint: text.indexOf("马上") });
    expect(resolveAnchor(anchor!, text).range).toEqual({ from: text.indexOf("马上"), to: text.indexOf("` 后文") });
  });
  it("uses rendered context to distinguish duplicates without matching hidden frontmatter or link destinations", () => {
    const text = "---\ntitle: 隐藏词\n---\n\n- 甲 **同一句** 结束\n- 乙 [[ref|同一句]] 收尾\n[资料](隐藏词)";
    expect(makeAnchorFromPlainSelection(text, "同一句", "乙 ", " 收尾")?.offsetHint).toBe(text.lastIndexOf("同一句"));
    expect(makeAnchorFromPlainSelection(text, "隐藏词", "资料", "")).toBeUndefined();
    expect(makeAnchorFromPlainSelection("左 重复 右\n左 重复 右", "重复", "左 ", " 右")).toBeUndefined();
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
  it("preserves a heading selection across distant edits and changes on both sides of its line", () => {
    const text = "## 来源：附录\n旧内容";
    const original = makeAnchor(text, { from: 3, to: 5 })!;
    const legacy = { ...original, updatedQuote: original.quote, status: "updatedByAgent" as const };
    expect(resolveAnchor(legacy, text).status).toBe("anchored");
    for (const next of ["## 来源：附录\n全新内容", "新增\n" + text, "### 资料来源（已核实）\n新内容"]) {
      const moved = anchorAfterAgentEdit(legacy, text, next);
      const from = next.indexOf("来源");
      expect(moved).toEqual(makeAnchor(next, { from, to: from + 2 }));
      expect(resolveAnchor(moved, next).status).toBe("anchored");
    }
    const edited = text.replace("来源", "参考");
    const updated = anchorAfterAgentEdit(original, text, edited);
    expect(updated).toMatchObject({ quote: "来源", updatedQuote: "参考", status: "updatedByAgent" });
    expect(anchorAfterAgentEdit(updated, edited, "新增\n" + edited)).toMatchObject({
      quote: "来源", updatedQuote: "参考", status: "updatedByAgent", offsetHint: 6
    });
    expect(anchorAfterAgentEdit(updated, edited, text)).toEqual(original);
  });
  it("updates the anchored selection on agent rewrite and handles undo", () => {
    const anchor = makeAnchor("first\nold\nlast", { from: 6, to: 9 })!;
    const after = "first\nnew plan\nlast";
    const updated = anchorAfterAgentEdit(anchor, "first\nold\nlast", after);
    expect(updated).toMatchObject({ quote: "old", updatedQuote: "new plan", status: "updatedByAgent" });
    expect(resolveAnchor(updated, after)).toEqual({ status: "updatedByAgent", range: { from: 6, to: 14 } });
    expect(resolveAnchor(updated, "first\nold\nlast").status).toBe("anchored");
  });
  it("resolves empty-line / EOF slash insertion to a zero-width range, not orphaned", () => {
    const blank = "alpha\n\nbeta\n";
    const at = blank.indexOf("\n\n") + 1; // caret on the empty line
    const anchor = insertionAnchor(blank, at);
    expect(anchor.quote).toBe("");
    expect(anchor.offsetHint).toBe(at);
    expect(anchor.prefix.endsWith("alpha\n") || anchor.prefix.endsWith("alpha")).toBe(true);
    expect(resolveAnchor(anchor, blank)).toEqual({ status: "anchored", range: { from: at, to: at } });

    const eof = "tail\n";
    const end = insertionAnchor(eof, eof.length);
    expect(resolveAnchor(end, eof)).toEqual({ status: "anchored", range: { from: eof.length, to: eof.length } });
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
  it.each(["\n", "\r\n"])("merges complete EOF padding symmetrically without duplicating blank lines (%j)", eol => {
    const base = "last" + eol;
    const padding = eol.repeat(2);
    const body = "append" + eol;
    for (const [left, right, expected] of [
      [padding, body, body + padding],
      [padding, body + eol, body + padding],
      [padding, body + padding, body + padding],
      [eol, padding, padding],
      [body, body, body]
    ] as const) {
      for (const [current, proposed] of [[base + left, base + right], [base + right, base + left]] as const) {
        expect(threeWayMerge(base, current, proposed)).toMatchObject({ kind: "clean", text: base + expected });
        expect(conflictRegions(base, current, proposed)).toEqual([]);
      }
    }
  });
  it("keeps the user's EOF line endings when both sides supply padding", () => {
    const base = "start\n";
    expect(threeWayMerge(base, base + "\r\n", base + "append\n\n")).toMatchObject({ text: base + "append\n\r\n" });
    expect(threeWayMerge(base, base + "append\n\r\n", base + "\n\n")).toMatchObject({ text: base + "append\n\r\n\n" });
  });
  it.each([
    ["a\nb\n", "a\n\nb\n", "a\nappend\nb\n"],
    ["a\n", "a\nhuman\n", "a\nagent\n"],
    ["a\n", "a\n  \n", "a\nagent\n"],
    ["a\n", "a\n\t\n", "a\nagent\n"],
    ["a\n", "a\n\n", "a\nagent"],
    ["a", "a\n\n", "a\nagent\n"]
  ])("keeps ambiguous changes conflicting (%j, %j, %j)", (base, current, proposed) => {
    expect(threeWayMerge(base, current, proposed).kind).toBe("conflict");
    expect(conflictRegions(base, current, proposed)).toHaveLength(1);
  });
  it("previews only the real overlap and retains the merged EOF on either decision", () => {
    const base = "A\nB\nC\n", current = "human\nB\nC\n\n\n", proposed = "agent\nB\nC\nappend\n";
    expect(threeWayMerge(base, current, proposed).kind).toBe("conflict");
    expect(conflictRegions(base, current, proposed)).toEqual([{
      currentFrom: 1, currentTo: 1, currentText: "human\n", proposedText: "agent\n", baseText: "A\n"
    }]);
    for (const prefer of ["ours", "theirs"] as const) {
      const expected = (prefer === "ours" ? "human" : "agent") + "\nB\nC\nappend\n\n\n";
      expect(resolvePrefer(base, current, proposed, prefer).text).toBe(expected);
      expect(resolvePrefer(base, proposed, current, prefer === "ours" ? "theirs" : "ours").text).toBe(expected);
    }
  });
  it("resolvePrefer takes AI only on conflict hunks and keeps non-overlapping human edits", () => {
    // Human changed A and B; AI changed A and C → adopting AI keeps B, takes AI's A, keeps/adds C.
    const base = "A\nB\nC\n";
    const current = "A!\nB!\nC\n";
    const proposed = "A!!\nB\nC!\n";
    expect(threeWayMerge(base, current, proposed).kind).toBe("conflict");
    expect(resolvePrefer(base, current, proposed, "theirs").text).toBe("A!!\nB!\nC!\n");
    expect(resolvePrefer(base, current, proposed, "ours").text).toBe("A!\nB!\nC!\n");
  });
  it("resolvePrefer replaces same-point inserts instead of concatenating AI+human", () => {
    const base = "a\nb\n";
    const current = "a\nx\nb\n";
    const proposed = "a\ny\nb\n";
    expect(threeWayMerge(base, current, proposed).kind).toBe("conflict");
    expect(resolvePrefer(base, current, proposed, "theirs").text).toBe("a\ny\nb\n");
    expect(resolvePrefer(base, current, proposed, "ours").text).toBe("a\nx\nb\n");
  });
  it("describe conflict regions without requiring a full-doc replace", () => {
    const regions = conflictRegions("alpha\nbeta\ngamma\n", "ALPHA\nbeta\nGAMMA\n", "alpha!\nbeta\ngamma\n");
    expect(regions.length).toBeGreaterThan(0);
    expect(regions.some(item => item.currentText.includes("ALPHA") || item.proposedText.includes("alpha!"))).toBe(true);
  });
  it("applyLocalEdits dispatches one CM6 change set for multi-hunk edits", () => {
    let doc = "line1\nline2\nline3\n";
    const dispatches: { from: number; to: number; insert: string }[][] = [];
    const editor = {
      getValue: () => doc,
      offsetToPos: (offset: number) => ({ line: 0, ch: offset }),
      replaceRange: () => { throw new Error("replaceRange should not run when cm.dispatch exists"); },
      setSelections: () => { throw new Error("must not restore absolute selections"); },
      scrollTo: () => { throw new Error("must not restore absolute scroll"); },
      cm: {
        dispatch: (tr: { changes: { from: number; to: number; insert: string }[] }) => {
          dispatches.push(tr.changes);
          // CM6 ChangeSet: all from/to refer to the original document.
          for (const change of [...tr.changes].sort((a, b) => b.from - a.from)) {
            doc = doc.slice(0, change.from) + change.insert + doc.slice(change.to);
          }
        }
      }
    };
    // Insert a header above while also editing the last line — single transaction.
    applyLocalEdits(editor, "line1\nline2\nline3\n", "HEAD\nline1\nline2\nLINE3\n");
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]!.length).toBeGreaterThan(1);
    expect(doc).toBe("HEAD\nline1\nline2\nLINE3\n");
    // Original mid-doc offset 6 ("line2") maps forward by the HEAD insert length.
    const head = "HEAD\n".length;
    expect(doc.slice(6 + head, 6 + head + 5)).toBe("line2");
  });
});
describe("non-overlapping floating card layout", () => {
  it("keeps the selected card on its anchor and nudges an earlier collision upward", () => {
    const placed = layoutCards([
      { id: "第二处正文锚点", anchor: 140, selected: true, height: 150 },
      { id: "第一处正文锚点", anchor: 80, height: 150 }
    ], 42, 600);

    expect(placed.map(card => card.id)).toEqual(["第一处正文锚点", "第二处正文锚点"]);
    const [first, second] = placed;
    expect(second!.top).toBe(140);
    expect(first!.top + 150 + 8).toBeLessThanOrEqual(second!.top);
  });

  it("keeps the nearest cards around the selected card in document order when space runs out", () => {
    const placed = layoutCards([
      { id: "first", anchor: 30, height: 40 },
      { id: "before", anchor: 100, height: 45 },
      { id: "selected", anchor: 100, height: 55, selected: true },
      { id: "after", anchor: 100, height: 50 },
      { id: "last", anchor: 140, height: 35 }
    ], 20, 186);

    expect(placed.map(card => [card.id, card.top])).toEqual([["before", 47], ["selected", 100], ["after", 163]]);
  });

  it("packs unselected cards forward from their anchors without reordering tied anchors", () => {
    const placed = layoutCards([
      { id: "later", anchor: 240, height: 70 },
      { id: "first", anchor: 180, height: 35 },
      { id: "second", anchor: 180, height: 45 }
    ], 42, 220);

    // "later" sits fully below the rail, so it keeps its natural top and does not pin to max.
    expect(placed.map(card => [card.id, card.top])).toEqual([["first", 180], ["second", 223], ["later", 240]]);
  });

  it("reserves anchor proximity for the selected card", () => {
    const placed = layoutCards([{ id: "low", anchor: 95, height: 32 }, { id: "high", anchor: 90, height: 70, selected: true },
      { id: "middle", anchor: 82, height: 38 }], 0, 245, 8);
    expect(placed).toHaveLength(3);
    expect(placed.find(item => item.id === "high")?.top).toBe(90);
    for (let i = 1; i < placed.length; i++) expect(placed[i]!.top - placed[i - 1]!.top - placed[i - 1]!.height).toBeGreaterThanOrEqual(8);
  });
  it("lets offscreen cards keep natural tops instead of clamping to the rail edges", () => {
    expect(layoutCards([{ id: "anchor", anchor: 120, height: 49, selected: true }, { id: "overflow", anchor: 40, height: 60 },
      { id: "too tall", anchor: 10, height: 200 }], 0, 100)).toEqual([
      { id: "overflow", anchor: 40, height: 60, top: 40 },
      { id: "anchor", anchor: 120, height: 49, top: 120, selected: true }
    ]);
    expect(layoutCards([{ id: "above", anchor: -80, height: 40, selected: true }], 10, 200))
      .toEqual([{ id: "above", anchor: -80, height: 40, top: -80, selected: true }]);
  });
  it("caps unselected cards and makes deferred cards reachable and selectable", () => {
    const targets = [40, 41, 42, 43].map((anchor, id) => ({ id: String(id), anchor }));
    const place = (selected: string) => layoutCards(targets.map(target => ({ ...target, selected: target.id === selected,
      height: Math.min(260, cardHeightLimit(target.id === selected, 8, 390)) })), 8, 390);
    expect(cardHeightLimit(false, 8, 490)).toBe(320);
    expect(cardHeightLimit(true, 8, 490)).toBe(460);
    expect(cardHeightLimit(true, 8, 120)).toBe(112);
    expect(cardHeightLimit(false, 50, 0)).toBe(0);
    const initial = place("0");
    expect(initial.map(card => card.id)).toEqual(["0"]);
    const { badges, scroll } = layoutBadges(targets.filter(target => !initial.some(card => card.id === target.id)), 8, 390);
    expect(scroll).toBe(false);
    expect(badges.map(({ top }) => top)).toEqual([41, 67, 93]);
    expect(place(badges[2]!.id).map(card => card.id)).toEqual(["3"]);
    expect(layoutBadges([{ anchor: 1000 }], 8, 100).badges[0]?.top).toBe(77);
    expect(layoutBadges(targets, 8, 70)).toMatchObject({ scroll: true, badges: { length: 4 } });
  });
});

it("relocates zero-width anchors by intact context, nearest duplicate, then bounded fallback", () => {
  const caret = insertionAnchor("left|right", 4);
  expect(resolveAnchor(caret, "heading\nleft|right").range?.from).toBe(12);
  expect(resolveAnchor(caret, "changed|right").range?.from).toBe(7);
  expect(resolveAnchor({ ...caret, offsetHint: 14 }, "left|right-left|right").range?.from).toBe(15);
  expect(resolveAnchor(caret, "ab").range).toEqual({ from: 2, to: 2 });
  expect(resolveAnchor(insertionAnchor("end", 3), "intro\nend").range?.from).toBe(9);
  expect(resolveAnchor(insertionAnchor("body", 0), "new\nbody").range?.from).toBe(4);
});

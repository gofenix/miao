import { expect, it } from "vitest";
import { inlineSelection } from "../src/editor/inlineSelection";

it.each(["/help", "/首页", "/api", "/tmp", "/ai", "/", ""])("opens AI writing after literal %j without changing the line", line => {
  const snapshot = "标题\n" + line;
  expect(inlineSelection({
    getCursor: () => ({ line: 1, ch: line.length }),
    posToOffset: pos => 3 + pos.ch,
    getValue: () => snapshot
  })).toEqual({ range: { from: snapshot.length, to: snapshot.length }, snapshot });
});

it("keeps the exact selected range", () => {
  expect(inlineSelection({
    getCursor: side => ({ line: 0, ch: side === "from" ? 1 : 4 }),
    posToOffset: pos => pos.ch,
    getValue: () => "a/bcd"
  }).range).toEqual({ from: 1, to: 4 });
});

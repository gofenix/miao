/** @vitest-environment happy-dom */
import { EditorView } from "@codemirror/view";
import { editLocationFlash, flashEditLine } from "../src/editor/editLocationFlash";
import { render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { Comments } from "../src/core/comments";
import { documentAnchor } from "../src/core/anchorEngine";
import { editLocations, locateEdit } from "../src/core/editLocations";
import { lineDiff } from "../src/core/lineDiff";
import { message, type CommentEditRecord } from "../src/core/types";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";
import { CommentCard } from "../src/ui/comments";
import { Draft } from "../src/ui/shared";

it("groups changes by contiguous logical lines using written UTF-16 offsets", () => {
  expect(editLocations("📎甲\n乙\n同\n尾", "📎子\n丑\n同\n末")).toEqual([{ from: 2, to: 5 }, { from: 8, to: 9 }]);
  expect(editLocations("甲", "甲\r\n春")).toEqual([{ from: 3, to: 4 }]);
  expect(editLocations("甲\n中\n乙", "甲\n乙")).toEqual([{ from: 2, to: 2 }]);
  expect(editLocations("甲\n乙", "甲")).toEqual([{ from: 1, to: 1 }]);
  expect(editLocations(null, "甲\n乙")).toEqual([{ from: 0, to: 3 }]);
  expect(editLocations(null, "")).toEqual([{ from: 0, to: 0 }]);
  expect(editLocations("甲", "甲")).toEqual([]);
});

it("locates an intact paragraph after concurrent edits but never guesses among duplicates", () => {
  const before = "开头\r\n旧结尾", after = "开头\r\n新结尾";
  const current = "题目\n改写开头\n新结尾";
  expect(locateEdit(before, after, current, 0)?.from).toBe(current.indexOf("新"));
  expect(locateEdit(before, after, current + "\n新结尾", 0)).toBeUndefined();
  expect(locateEdit(before, after, current + "已改", 0)).toBeUndefined();
  expect(locateEdit("甲\n删\n乙", "甲\n乙", "序\n甲\n乙", 0)).toEqual({ from: 4, to: 4 });
});

it("cycles a saved comment's actual merged edits and retires the receipt only on successful undo", async () => {
  const before = "甲\n手改\n乙", after = "A\n手改\nB";
  let body = "冲突\n手改\nB";
  const edit: CommentEditRecord = {
    base: "甲\n原稿\n乙", beforeApply: before, appliedText: after, status: "applied", autoMerged: true,
    addedLines: 2, removedLines: 2, diffLines: lineDiff(before, after), reverted: false
  };
  const reply = { ...message("assistant", "done"), editRecord: edit };
  const thread = { id: "thread", messages: [message("user", "edit"), reply], anchor: documentAnchor() };
  const comments = new Comments({
    get: async () => ({ id: "n", threads: [thread] }), save: vi.fn(), rename: vi.fn(), delete: vi.fn()
  }, { read: async () => body, update: async (_, change) => { body = change(body); },
    readTitle: vi.fn(), renameTitle: vi.fn() }, vi.fn(), vi.fn(), vi.fn());
  await comments.open("folder/n.md");
  const openFile = vi.fn(), onReverted = vi.fn(), report = vi.fn();
  const runtime = new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn());
  const draft = new Draft();
  const ui = { runtime, comments, openFile, onReverted, sendToAgent: true, remove: vi.fn(), quoteChat: vi.fn(),
    reveal: vi.fn(), draftFor: () => draft, actions: { attach: vi.fn(), remove: vi.fn(), report } };
  const host = document.createElement("div");
  document.body.append(host);
  const paint = () => render(<CommentCard ui={ui} thread={thread} source={body} />, host);
  const off = comments.subscribe(paint);
  act(paint);
  try {
    const jump = () => host.querySelector<HTMLButtonElement>('[aria-label="查看修改位置"]');
    expect(jump()?.textContent).toBe("查看 2 处");
    for (const index of [0, 1, 0]) {
      act(() => jump()!.click());
      expect(openFile).toHaveBeenLastCalledWith("folder/n.md", { path: "folder/n.md", before, after }, index);
      expect(jump()?.textContent).toBe((index + 1) + "/2 处");
    }
    const diff = host.querySelector<HTMLDetailsElement>("details.miao-edit-diff")!;
    expect(diff.open).toBe(false);
    expect(diff.querySelector(".miao-diff-lines")).toBeNull();
    for (const open of [true, false]) {
      act(() => { diff.open = open; diff.dispatchEvent(new Event("toggle")); });
      expect(!!diff.querySelector(".miao-diff-lines")).toBe(open);
      expect(jump()).toBeTruthy();
    }
    const undo = () => host.querySelector<HTMLButtonElement>(".miao-edit-undo")!.click();
    await act(async () => { undo(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(report).toHaveBeenCalledOnce();
    expect(onReverted).not.toHaveBeenCalled();
    expect(jump()).toBeTruthy();
    body = after;
    await act(async () => { undo(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(onReverted).toHaveBeenCalledWith(thread.id, reply.id);
    expect(body).toBe(before);
    expect(jump()).toBeNull();
    expect(host.querySelector("details.miao-edit-diff")).toBeTruthy();
  } finally { off(); act(() => render(null, host)); host.remove(); comments.dispose(); }
});

it("flashes just the requested CM line without changing selection and clears it on edits or expiry", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const view = new EditorView({ parent: document.body, doc: "one\ntwo\nthree", extensions: [editLocationFlash] });
  try {
    view.dispatch({ selection: { anchor: 0, head: 2 } });
    const line = () => view.dom.querySelector(".miao-edit-location-flash");
    flashEditLine(view, 1);
    expect(line()?.textContent).toBe("two");
    vi.advanceTimersByTime(1000);
    flashEditLine(view, 2);
    vi.advanceTimersByTime(501);
    expect(line()?.textContent).toBe("three");
    expect(view.state.selection.main).toMatchObject({ from: 0, to: 2 });
    vi.advanceTimersByTime(1000);
    expect(line()).toBeNull();
    flashEditLine(view, 1);
    view.dispatch({ changes: { from: 0, insert: "new\n" } });
    expect(line()).toBeNull();
  } finally { view.destroy(); vi.useRealTimers(); }
});

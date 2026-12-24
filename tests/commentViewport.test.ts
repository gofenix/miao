/** @vitest-environment happy-dom */
import { EditorView } from "@codemirror/view";
import { afterEach, expect, it, vi } from "vitest";
import { makeAnchor, resolveAnchor } from "../src/core/anchorEngine";
import { Comments } from "../src/core/comments";
import { commentEditorExtension } from "../src/editor/floatingCommentLayer";
import type { CommentUI } from "../src/ui/comments";
import type { CommentThread } from "../src/core/types";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

async function fixture(source: string, threads: CommentThread[]) {
  vi.useFakeTimers();
  const comments = new Comments({
    get: async path => ({ id: path, threads: path === "a.md" ? threads : [] }),
    save: async () => {}, rename: vi.fn(), delete: vi.fn()
  }, { read: vi.fn(), update: vi.fn(), readTitle: vi.fn(), renameTitle: vi.fn() }, vi.fn(), vi.fn(), vi.fn());
  await comments.open("a.md");
  const update = vi.spyOn(comments, "updateSource");
  const view = new EditorView({ doc: source, parent: document.body, extensions: commentEditorExtension({
    ui: () => ({ comments } as CommentUI), wideThreshold: () => 1200, avoidChat: vi.fn(),
    path: () => comments.path, bottomReserve: () => 0
  }) });
  const rect = new DOMRect(0, 0, 500, 400);
  const measure = vi.spyOn(view.dom, "getBoundingClientRect").mockReturnValue(rect);
  vi.spyOn(view.scrollDOM, "getBoundingClientRect").mockReturnValue(rect);
  const tick = () => vi.advanceTimersByTime(80);
  tick();
  return { comments, view, measure, update, tick, destroy: () => { view.destroy(); comments.dispose(); } };
}

it("skips measurements on an empty scroll and refreshes an in-place thread without rescanning on scroll", async () => {
  const q = await fixture("prefix quote", []);
  try {
    q.update.mockClear();
    q.measure.mockClear();
    q.view.scrollDOM.dispatchEvent(new Event("scroll"));
    q.tick();
    expect(q.update).not.toHaveBeenCalled();
    expect(q.measure).not.toHaveBeenCalled();
    q.comments.threads.push({ id: "t", messages: [], anchor: makeAnchor("prefix quote", { from: 7, to: 12 })! });
    q.comments.contentsEdited();
    q.tick();
    expect(q.update).toHaveBeenCalled();
    expect(q.view.dom.querySelector("[data-miao-thread]")?.textContent).toBe("quote");
    q.update.mockClear();
    q.view.scrollDOM.dispatchEvent(new Event("scroll"));
    q.tick();
    expect(q.update).not.toHaveBeenCalled();
    await q.comments.open("b.md");
    q.tick();
    expect(q.view.dom.querySelector("[data-miao-thread]")).toBeNull();
  } finally { q.destroy(); }
});

it("tracks the mapped copy through repeated paragraphs, deletion, and restoration", async () => {
  const paragraph = "a".repeat(70) + "quote" + "b".repeat(70);
  const body = paragraph + "\n" + paragraph;
  const from = body.lastIndexOf("quote");
  const anchor = makeAnchor(body, { from, to: from + 5 })!;
  const q = await fixture(body, [{ id: "t", anchor, messages: [] }]);
  try {
    q.view.dispatch({ changes: { from: 0, insert: paragraph + "\n" } });
    q.tick();
    const updated = q.view.state.doc.toString();
    expect(q.comments.resolveBody(anchor, updated).range?.from).toBe(updated.lastIndexOf("quote"));
    expect(resolveAnchor(structuredClone(anchor), updated).range?.from).toBe(updated.lastIndexOf("quote"));
    q.view.dispatch({ changes: { from: 0, to: updated.length, insert: "deleted" } });
    q.tick();
    expect(q.comments.isHistorical(q.comments.threads[0]!)).toBe(false);
    expect(q.comments.isOrphaned(q.comments.threads[0]!)).toBe(true);
    q.view.dispatch({ changes: { from: 0, to: 7, insert: body } });
    q.tick();
    expect(q.comments.isHistorical(q.comments.threads[0]!)).toBe(false);
    expect(q.comments.isOrphaned(q.comments.threads[0]!)).toBe(false);
    expect(q.comments.resolveBody(anchor, body).range?.from).toBe(from);
  } finally { q.destroy(); }
});

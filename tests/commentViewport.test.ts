/** @vitest-environment happy-dom */
import { EditorView } from "@codemirror/view";
import type { MarkdownView } from "obsidian";
import { afterEach, expect, it, vi } from "vitest";
import { makeAnchor, resolveAnchor } from "../src/core/anchorEngine";
import { Comments } from "../src/core/comments";
import { commentEditorExtension } from "../src/editor/floatingCommentLayer";
import { ReadingCommentLayer } from "../src/editor/readingCommentLayer";
import type { CommentUI } from "../src/ui/comments";
import type { CommentThread } from "../src/core/types";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

const url = "https://x.com/maxxu33/status/2136766146883752244";
const linkNote = "\n" + url;
const linkHtml = `<p><a class="external-link" href="${url}">${url}</a></p>`;
const blankNote = "\n   \n";

async function commentBridge(threads: CommentThread[]) {
  vi.useFakeTimers();
  const comments = new Comments({
    get: async path => ({ id: path, threads: path === "a.md" ? threads : [] }),
    save: async () => {}, rename: vi.fn(), delete: vi.fn()
  }, { read: vi.fn(), update: vi.fn(), readTitle: vi.fn(), renameTitle: vi.fn() }, vi.fn(), vi.fn(), vi.fn());
  await comments.open("a.md");
  const bridge = {
    ui: () => ({ comments } as CommentUI), wideThreshold: () => 1200, avoidChat: vi.fn(),
    path: () => comments.path, bottomReserve: () => 0
  };
  return { comments, bridge };
}

async function fixture(source: string, threads: CommentThread[]) {
  const { comments, bridge } = await commentBridge(threads);
  const update = vi.spyOn(comments, "updateSource");
  const view = new EditorView({ doc: source, parent: document.body, extensions: commentEditorExtension(bridge) });
  const rect = new DOMRect(0, 0, 500, 400);
  const measure = vi.spyOn(view.dom, "getBoundingClientRect").mockReturnValue(rect);
  vi.spyOn(view.scrollDOM, "getBoundingClientRect").mockReturnValue(rect);
  const tick = () => vi.advanceTimersByTime(80);
  tick();
  return { comments, view, measure, update, tick, destroy: () => { view.destroy(); comments.dispose(); } };
}

function selectBody(view: EditorView) {
  vi.spyOn(view, "coordsAtPos").mockReturnValue(new DOMRect(12, 60, 1, 20));
  view.focus();
  expect(view.hasFocus).toBe(true);
  view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
}

it("shows the toolbar for the whole focused note and dismisses it on Escape", async () => {
  const q = await fixture(linkNote, []);
  try {
    selectBody(q.view);
    q.tick();
    expect(q.view.dom.querySelector(".miao-selection-toolbar")).not.toBeNull();
    q.view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    q.tick();
    expect(q.view.dom.querySelector(".miao-selection-toolbar")).toBeNull();
    expect(q.view.state.selection.main).toMatchObject({ from: 0, to: q.view.state.doc.length });
  } finally { q.destroy(); }
});

it("hides the toolbar when the entire selected note is whitespace", async () => {
  const q = await fixture(blankNote, []);
  try {
    selectBody(q.view);
    q.tick();
    expect(q.view.dom.querySelector(".miao-selection-toolbar")).toBeNull();
  } finally { q.destroy(); }
});

async function readingFixture(source: string, html: string, threads: CommentThread[] = []) {
  const { comments, bridge } = await commentBridge(threads);
  const preview = document.createElement("div");
  const sizer = document.createElement("div");
  sizer.className = "markdown-preview-sizer";
  sizer.innerHTML = html;
  preview.append(sizer);
  document.body.append(preview);
  const view = { file: { path: comments.path }, previewMode: { get: () => source } } as MarkdownView;
  const layer = new ReadingCommentLayer(view, preview, bridge);
  const selection = window.getSelection()!;
  vi.spyOn(preview.querySelector(".miao-reading-layer")!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 500, 400));
  const select = (node: Node = sizer) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    vi.spyOn(range, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 60, 300, 20));
    selection.removeAllRanges();
    selection.addRange(range);
    vi.advanceTimersByTime(80);
  };
  const destroy = () => {
    layer.destroy();
    selection.removeAllRanges();
    preview.remove();
    comments.dispose();
  };
  return { comments, preview, select, destroy };
}

it.each([
  { source: linkNote, html: linkHtml, visible: true },
  { source: blankNote, html: blankNote, visible: false },
  { source: "note", html: '<p>note<a class="footnote-backref" href="#fnref">↩︎</a></p>', visible: true }
])("sets reading toolbar visibility to $visible for the entire rendered note $source", async ({ source, html, visible }) => {
  const q = await readingFixture(source, html);
  try {
    q.select();
    expect(!!q.preview.querySelector(".miao-selection-toolbar")).toBe(visible);
  } finally { q.destroy(); }
});

it("anchors a reading selection inside an external link to the URL in the source", async () => {
  const q = await readingFixture(linkNote, linkHtml);
  try {
    q.select(q.preview.querySelector("a.external-link")!.firstChild!);
    const toolbar = q.preview.querySelector(".miao-selection-toolbar");
    expect(toolbar).not.toBeNull();
    const startDraft = vi.spyOn(q.comments, "startDraft").mockImplementation(() => {});
    toolbar!.querySelectorAll("button")[1]!.click();
    expect(startDraft).toHaveBeenCalledOnce();
    const [anchor] = startDraft.mock.calls[0]!;
    expect(anchor.quote).toBe(url);
    expect(resolveAnchor(anchor, linkNote).range).toEqual({ from: 1, to: linkNote.length });
  } finally { q.destroy(); }
});

it("preserves native clicks on a reading highlight inside an external link", async () => {
  const anchor = makeAnchor(linkNote, { from: 1, to: linkNote.length })!;
  const q = await readingFixture(linkNote, linkHtml, [{ id: "t", anchor, messages: [] }]);
  try {
    vi.advanceTimersByTime(80);
    const mark = q.preview.querySelector('a.external-link > mark.miao-reading-mark[data-miao-thread="t"]');
    expect(mark?.textContent).toBe(url);
    const select = vi.spyOn(q.comments, "selectInRail");
    const onLinkClick = vi.fn();
    mark!.closest("a")!.addEventListener("click", onLinkClick);
    vi.spyOn(window, "open").mockReturnValue(null);
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    mark!.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(false);
    expect(onLinkClick).toHaveBeenCalledWith(click);
    expect(select).not.toHaveBeenCalled();
    expect(q.comments.selected).toBeUndefined();
  } finally { q.destroy(); }
});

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

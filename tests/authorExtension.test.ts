/** @vitest-environment happy-dom */
import { Transaction } from "@codemirror/state";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";
import { defaultKeymap, history, redo, undo } from "@codemirror/commands";
import { expect, it, vi } from "vitest";
import type { Author } from "../src/core/authorship";
import { createAuthorExtension } from "../src/editor/authorExtension";

function mount(doc: string, owners: (Author | undefined)[] = []) {
  let path: string | undefined = "note.md", enabled = true;
  const source = {
    load: vi.fn(async (_: string) => {}), subscribe: vi.fn(() => vi.fn()),
    edited: vi.fn(), authors: vi.fn((_path: string, _text: string) => owners)
  };
  const extension = createAuthorExtension(source, () => path, () => enabled);
  const view = new EditorView({ doc, parent: document.body, extensions: [
    history(), keymap.of(defaultKeymap), lineNumbers(), extension.extension
  ] });
  const labels = () => Array.from(view.contentDOM.querySelectorAll<HTMLElement>("[data-miao-author-label]"),
    el => el.dataset.miaoAuthorLabel);
  const type = (insert: string, event = "input.type") => view.dispatch({
    ...view.state.replaceSelection(insert), userEvent: event
  });
  return {
    view, source, labels, type, flush: extension.flush,
    toggle(value: boolean) { enabled = value; extension.refresh(); },
    open(next: string | undefined, text: string) {
      path = next;
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
    },
    destroy() { view.destroy(); view.dom.remove(); }
  };
}

it("marks only known runs in CM, spanning blank lines but skipping front matter and leaving text untouched", async () => {
  const doc = "---\nkey: value\n---\nfirst\n\nsecond\nunknown\nthird\nfourth\nfifth\nsixth";
  const { view, source, labels, toggle, open, destroy } = mount(doc,
    ["me", "me", "me", "pi", undefined, "pi", undefined, "pi", "codex", "claude", "agy"]);
  try {
    await vi.waitFor(() => expect(labels()).toEqual(["Pi", "Pi", "Codex", "Claude", "Agy"]));
    expect(view.contentDOM.querySelectorAll(".miao-authored-line")).toHaveLength(7);
    expect(view.contentDOM.querySelectorAll(".cm-line")[4]?.getAttribute("data-miao-author")).toBe("pi");
    expect(view.state.doc.toString()).toBe(doc);
    expect(view.contentDOM.textContent).not.toContain("Codex");
    view.dispatch({ selection: { anchor: 18, head: 22 } });
    toggle(false);
    await vi.waitFor(() => expect(labels()).toEqual([]));
    expect(view.dom.classList.contains("miao-authorship-enabled")).toBe(false);
    expect(view.state.selection.main).toMatchObject({ anchor: 18, head: 22 });
    toggle(true);
    await vi.waitFor(() => expect(labels()).toHaveLength(5));
    expect(view.dom.classList.contains("miao-authorship-enabled")).toBe(true);
    open("other.md", "mine");
    await vi.waitFor(() => expect(labels()).toEqual(["我"]));
    expect(source.load).toHaveBeenLastCalledWith("other.md");
    open(undefined, "");
    expect(labels()).toEqual([]);
    expect(view.dom.classList.contains("miao-authorship-enabled")).toBe(false);
    expect(source.edited).not.toHaveBeenCalled();
  } finally { destroy(); }
});

it("batches real CM changes, keeps a pasted suffix intact and flushes before external writes", async () => {
  const { view, source, type, flush, destroy } = mount("original\nother");
  try {
    type("A");
    type("B", "input.type.compose");
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "\nC\n");
    view.contentDOM.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    expect(source.edited).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(source.edited).toHaveBeenCalledExactlyOnceWith(
      "note.md", "AB\nC\noriginal\nother", [{ from: 0, to: 1 }]));
    view.dispatch({ changes: { from: 0, to: 2, insert: "agent" } });
    view.dispatch({ changes: { from: 0, insert: "sync" }, userEvent: "input", annotations: Transaction.remote.of(true) });
    flush();
    expect(source.edited).toHaveBeenCalledTimes(1);
    view.dispatch({ selection: { anchor: 0 } });
    type("mine");
    const before = view.state.doc.toString();
    view.dispatch({ changes: { from: 0, insert: "external" } });
    expect(source.edited).toHaveBeenLastCalledWith("note.md", before, [{ from: 0, to: 0 }]);
    expect(undo(view)).toBe(true);
    expect(redo(view)).toBe(true);
    flush();
    expect(source.edited).toHaveBeenCalledTimes(2);
  } finally { destroy(); }
});

it("does not transfer authorship to neighbouring lines on Enter or whole-line deletes", async () => {
  const { view, source, flush, destroy } = mount("head\nold\ntail");
  try {
    view.dispatch({ selection: { anchor: 4 } });
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(view.state.doc.toString()).toBe("head\n\nold\ntail");
    flush();
    expect(source.edited).toHaveBeenLastCalledWith("note.md", "head\n\nold\ntail", [{ from: 1, to: 1 }]);
    view.dispatch({ changes: { from: 0, to: 6 }, userEvent: "delete.selection" });
    flush();
    expect(source.edited).toHaveBeenLastCalledWith("note.md", "old\ntail", []);
    view.dispatch({ changes: { from: 3, to: 8 }, userEvent: "delete.line" });
    flush();
    expect(source.edited).toHaveBeenLastCalledWith("note.md", "old", []);
    view.dispatch({ selection: { anchor: 2 } });
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
    flush();
    expect(source.edited).toHaveBeenLastCalledWith("note.md", "od", [{ from: 0, to: 0 }]);
  } finally { destroy(); }
});

it("renders only visible lines and does not rescan a large note for each keystroke", async () => {
  const { view, source, type, destroy } = mount("a\n".repeat(10000), Array(10000).fill("pi"));
  try {
    await vi.waitFor(() => expect(view.contentDOM.querySelector(".miao-authored-line")).toBeTruthy());
    expect(view.contentDOM.querySelectorAll(".miao-authored-line").length).toBeLessThan(500);
    source.authors.mockClear();
    for (let n = 0; n < 20; n++) type("x");
    expect(source.authors).not.toHaveBeenCalled();
    expect(source.edited).not.toHaveBeenCalled();
  } finally { destroy(); }
  expect(source.edited).toHaveBeenCalledTimes(1);
});

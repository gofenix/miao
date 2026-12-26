/** @vitest-environment happy-dom */
import { setLanguage } from "../src/i18n";
import { Transaction, type Extension } from "@codemirror/state";
import { Decoration, EditorView, keymap, lineNumbers, WidgetType } from "@codemirror/view";
import { defaultKeymap, history, redo, undo } from "@codemirror/commands";
import { expect, it, vi } from "vitest";
import type { Author } from "../src/core/authorship";
import { createAuthorExtension } from "../src/editor/authorExtension";

function mount(doc: string, owners: (Author | undefined)[] = [], extra: Extension = []) {
  let path: string | undefined = "note.md", enabled = true;
  const source = {
    load: vi.fn(async (_: string) => {}), subscribe: vi.fn(() => vi.fn()),
    edited: vi.fn(), authors: vi.fn((_path: string, _text: string) => owners)
  };
  const extension = createAuthorExtension(source, () => path, () => enabled);
  const view = new EditorView({ doc, parent: document.body, extensions: [
    history(), keymap.of(defaultKeymap), lineNumbers(), extension.extension, extra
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

it("maps a delayed live-preview table to its own source rows, never a separator, embedded editor, or neighbour", async () => {
  const widget = document.createElement("div");
  widget.className = "cm-embed-block cm-table-widget";
  const replacement = new class extends WidgetType { toDOM() { return widget; } }();
  const rows = ["before", "| A |", "| :- |", "| B |", "| C |", "| D |", "| E |", "after"];
  const doc = rows.join("\n");
  const { view, toggle, labels, destroy } = mount(doc, ["pi", "pi", "me", "pi", undefined, "pi", "claude", "claude"],
    EditorView.decorations.of(Decoration.set([Decoration.replace({ widget: replacement, block: true })
      .range(doc.indexOf("|"), doc.lastIndexOf("|") + 1)])));
  const marks = () => [...view.scrollDOM.querySelectorAll<HTMLElement>(".miao-table-authors > span")];
  try {
    await vi.waitFor(() => expect(widget.isConnected).toBe(true));
    widget.innerHTML = '<div class="table-wrapper"><table><thead><tr><th>A</th></tr></thead><tbody>' +
      ["B", "C", "D", "E"].map(cell => "<tr><td>" + cell + "</td></tr>").join("") + "</tbody></table></div>";
    const table = widget.querySelector("table")!;
    table.getBoundingClientRect = () => new DOMRect(view.dom.classList.contains("miao-editor-expanded") ? 210 : 337, 40, 320, 150);
    Array.from(table.rows).forEach((row, i) => {
      row.getBoundingClientRect = () => new DOMRect(80, 40 + i * 30, 320, 30);
    });
    await vi.waitFor(() => expect(marks().map(m => m.dataset.miaoAuthorLabel)).toEqual(["Pi", "Pi", "Claude"]));
    expect(marks().map(m => m.style.height)).toEqual(["60px", "30px", "30px"]);
    expect(labels()).toEqual(["Pi", "Claude"]);
    expect(widget.querySelector(".miao-authored-line")).toBeNull();
    expect(view.state.doc.toString()).toBe(doc);
    // Opening the rail shifts a centred note without changing the table's width.
    const overlay = view.scrollDOM.querySelector<HTMLElement>(".miao-table-authors")!;
    overlay.getBoundingClientRect = () => new DOMRect(60, 10, 0, 0);
    view.dom.classList.add("miao-editor-expanded");
    await vi.waitFor(() => expect(marks()[0]?.style.left).toBe("150px"));
    expect(marks()[0]?.style.top).toBe("30px");
    view.dom.classList.remove("miao-editor-expanded");
    await vi.waitFor(() => expect(marks()[0]?.style.left).toBe("277px"));
    toggle(false);
    await vi.waitFor(() => expect(marks()).toHaveLength(0));
    toggle(true);
    await vi.waitFor(() => expect(marks()).toHaveLength(3));
    table.deleteRow(-1);
    await vi.waitFor(() => expect(marks()).toHaveLength(0));
  } finally { destroy(); }
});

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
    await vi.waitFor(() => expect(view.dom.classList.contains("miao-authorship-enabled")).toBe(true));
    expect(labels()).toEqual(["我"]);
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

it("translates the local author while preserving the agent name", async () => {
  setLanguage("en");
  try {
    const q = mount("one\ntwo", ["me", "pi"]);
    try { await vi.waitFor(() => expect(q.labels()).toEqual(["Me", "Pi"])); }
    finally { q.destroy(); }
  } finally { setLanguage("zh"); }
});

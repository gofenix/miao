/** @vitest-environment happy-dom */
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { mentionedAnyAgent, RuntimeSelection } from "../src/runtime/runtimeSelection";
import { Composer } from "../src/ui/composer";
import { NoteSearch, searchNotes, vaultNoteSource, type NoteSource } from "../src/ui/noteMention";
import { setCaret } from "../src/ui/quoteEditor";
import { Draft } from "../src/ui/shared";

const host = document.body.appendChild(document.createElement("div"));
afterEach(() => act(() => render(null, host)));

function largeVault() {
  const files = Array.from({ length: 10000 }, (_, i) => ({ path: `项目${i % 50}/sub${i % 7}/Meeting notes ${i}.md`, basename: `Meeting notes ${i}`, stat: { mtime: i } }));
  const meta = new Map(files.map((file, i) => [file.path, { frontmatter: { aliases: [`alias-${i}`, `会议${i}`] } }]));
  const getMarkdownFiles = vi.fn(() => files);
  const getFileCache = vi.fn((file: { path: string }) => meta.get(file.path) ?? null);
  return { source: vaultNoteSource({ vault: { getMarkdownFiles }, metadataCache: { getFileCache } }), getMarkdownFiles, getFileCache };
}

function mount(notes: NoteSource, comment = false) {
  const load = async () => ({ models: [], defaultEfforts: [] });
  const runtime = new RuntimeSelection({ pi: load, codex: load }, { agent: "pi", model: "", thinking: "" }, vi.fn());
  const draft = new Draft(), set = vi.fn();
  const actions = { attach: vi.fn(), remove: vi.fn(), report: vi.fn(), notes };
  act(() => render(<Composer draft={draft} runtime={runtime} submit={vi.fn()} actions={actions} placeholder="输入"
    comment={comment ? { toAgent: false, set } : undefined} />, host));
  const input = host.querySelector<HTMLElement>(".miao-composer-input")!;
  const type = (text: string) => act(() => {
    input.focus();
    input.replaceChildren(document.createTextNode(text));
    setCaret(input, text.length);
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  });
  return { runtime, draft, set, input, type };
}

it("reads a 10k-note vault once per open mention", () => {
  const { source, getMarkdownFiles, getFileCache } = largeVault();
  const { type } = mount(source);
  const word = "alias-99";
  for (let i = 0; i <= word.length; i++) type("@" + word.slice(0, i));
  expect(getMarkdownFiles).toHaveBeenCalledOnce();
  expect(getFileCache).toHaveBeenCalledTimes(10000);
  expect(document.querySelectorAll(".miao-note-option")).toHaveLength(8);
  type("done");
  type("@alias");
  expect(getMarkdownFiles).toHaveBeenCalledTimes(2);
});

it("narrows growing queries without changing results", () => {
  const { source } = largeVault();
  for (const word of ["meeting", "alias-99", "会议12", "zzzzzz"]) {
    const search = new NoteSearch(source);
    for (let i = 0; i <= word.length; i++) {
      const query = word.slice(0, i);
      expect(search.find(query)).toEqual(searchNotes(source, query));
    }
    expect(search.find(word.slice(0, 2))).toEqual(searchNotes(source, word.slice(0, 2)));
  }
});

it.each([false, true])("does not switch agents while searching notes (comment=%s)", comment => {
  const source = vaultNoteSource({ vault: { getMarkdownFiles: () => [{ path: "codex-notes.md" }] } });
  const { runtime, draft, set, input, type } = mount(source, comment);
  for (const text of ["@c", "@co", "@code", "@codex", "@codex-", "@codex-n"]) type(text);
  expect(runtime.value.agent).toBe("pi");
  expect(set).not.toHaveBeenCalled();
  expect(host.querySelector(".miao-recipient")).toBeNull();
  act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  expect(draft.text).toBe("[[codex-notes.md]] ");
  expect(runtime.value.agent).toBe("pi");
  expect(mentionedAnyAgent("[[@codex.md]]")).toBeUndefined();
});

it("still applies an agent chosen from the mention list", () => {
  const source = vaultNoteSource({ vault: { getMarkdownFiles: () => [{ path: "codex-notes.md" }] } });
  const { runtime, input, type } = mount(source, true);
  type("@codex");
  expect(runtime.value.agent).toBe("pi");
  act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  expect(runtime.value.agent).toBe("codex");
});

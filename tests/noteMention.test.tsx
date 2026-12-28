/** @vitest-environment happy-dom */
import type { App } from "obsidian";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";
import { Composer } from "../src/ui/composer";
import { contextMentions, detectMention, mentionToken, searchNotes, vaultNoteSource } from "../src/ui/noteMention";
import { setCaret } from "../src/ui/quoteEditor";
import { Draft } from "../src/ui/shared";

const host = document.body.appendChild(document.createElement("div"));
export const fromObsidian = (app: App) => vaultNoteSource(app);
afterEach(() => act(() => render(null, host)));

type NoteFile = { path: string; basename: string; stat: { mtime: number } };
const file = (path: string, mtime = 0): NoteFile => ({ path, basename: path.split("/").at(-1)!.replace(/\.md$/, ""), stat: { mtime } });
function vault(files: NoteFile[], aliases: Record<string, unknown> = {}) {
  const getMarkdownFiles = vi.fn(() => files);
  const cachedRead = vi.fn();
  const app = {
    vault: { getMarkdownFiles, cachedRead, configDir: ".obsidian" },
    metadataCache: { getFileCache: (item: NoteFile) => aliases[item.path] ? { frontmatter: { aliases: aliases[item.path] } } : null }
  };
  return { source: vaultNoteSource(app), getMarkdownFiles, cachedRead };
}

it("reads vault metadata only on demand and caps results at 8", () => {
  const { source, getMarkdownFiles, cachedRead } = vault(Array.from({ length: 20 }, (_, i) => file(`notes/plan-${i}.md`, i)));
  expect(getMarkdownFiles).not.toHaveBeenCalled();
  const found = searchNotes(source, "plan");
  expect(found).toHaveLength(8);
  expect(found[0]).toEqual({ path: "notes/plan-19.md", name: "plan-19", folder: "notes" });
  expect(cachedRead).not.toHaveBeenCalled();
});

it("ranks name matches first, uses aliases and skips hidden files", () => {
  const { source } = vault([file("a/weekly.md"), file("b/my-week.md"), file("c/week.md"), file("d/other.md"), file(".obsidian/week.md")],
    { "d/other.md": ["weekend"] });
  expect(searchNotes(source, "week").map(note => note.path)).toEqual(["c/week.md", "a/weekly.md", "d/other.md", "b/my-week.md"]);
});

it("keeps agents ahead of notes", () => {
  const { source } = vault([file("claude-notes.md"), file("周报/本周.md")]);
  expect(contextMentions(["pi", "claude"], "cl", source).map(mentionToken)).toEqual(["@Claude ", "[[claude-notes.md]] "]);
  expect(contextMentions(["pi", "claude"], "cc", source)[0]).toEqual({ agent: "claude" });
  expect(contextMentions(["pi"], "本周", source)).toEqual([{ note: { path: "周报/本周.md", name: "本周", folder: "周报" } }]);
  expect(contextMentions(["pi"], "")).toEqual([{ agent: "pi" }]);
});

it("detects note queries with the existing boundaries", () => {
  expect(detectMention("看 @周报/本", 7, true)).toEqual({ from: 2, query: "周报/本" });
  expect(detectMention("@", 1, true)).toEqual({ from: 0, query: "" });
  expect(detectMention("me@example.com", 14, true)).toBeUndefined();
  expect(detectMention("`@code", 6, true)).toBeUndefined();
  expect(detectMention("@done ", 6, true)).toBeUndefined();
  expect(detectMention("@周报", 3, false)).toBeUndefined();
  expect(detectMention("@周报", 3, true, true)).toEqual({ from: 0, query: "周报" });
});

it.each([false, true])("inserts a note link from the composer (comment=%s)", comment => {
  const draft = new Draft(), submit = vi.fn();
  const runtime = new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn());
  const actions = { attach: vi.fn(), remove: vi.fn(), report: vi.fn(), notes: vault([file("work/plan.md")]).source };
  act(() => render(<Composer draft={draft} runtime={runtime} submit={submit} actions={actions} placeholder="输入"
    comment={comment ? { toAgent: false, set: vi.fn() } : undefined} />, host));
  expect(host.querySelector(".miao-add-image")!.getAttribute("aria-label")).toBe("添加图片或文档");
  const input = host.querySelector<HTMLElement>(".miao-composer-input")!;
  act(() => {
    input.focus();
    input.replaceChildren(document.createTextNode("看看 @plan"));
    setCaret(input, 8);
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  });
  const option = document.querySelector<HTMLButtonElement>(".miao-mention .miao-note-option")!;
  expect(option.querySelector(".miao-note-option-name")!.textContent).toBe("plan");
  expect(option.querySelector(".miao-note-option-folder")!.textContent).toBe("work");
  act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  expect(draft.text).toBe("看看 [[work/plan.md]] ");
  expect(submit).not.toHaveBeenCalled();
});

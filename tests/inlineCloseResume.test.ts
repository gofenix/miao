/** @vitest-environment happy-dom */
import { EditorView } from "@codemirror/view";
import { expect, it, vi } from "vitest";
import { InlineAgent } from "../src/core/inlineAgent";
import { PresenceBoard } from "../src/core/presence";
import type { DocJob, DocResult } from "../src/core/comments";
import { inlineAiEditorExtension } from "../src/editor/inlineAiExtension";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";

const key = (input: HTMLElement, name: string, options: KeyboardEventInit = {}) =>
  input.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...options }));

function type(input: HTMLTextAreaElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function fixture(execute?: (job: DocJob) => Promise<DocResult>) {
  const report = vi.fn();
  const run = execute ?? vi.fn(async () => ({ status: "done" as const, text: "", segments: [] }));
  const inline = new InlineAgent(
    { read: async () => "text", update: vi.fn(), readTitle: async () => "n", renameTitle: vi.fn() },
    run, new PresenceBoard(), report, () => ({ agent: "pi", model: "", thinking: "" })
  );
  const load = async () => ({ models: [], defaultEfforts: [] });
  const runtime = new RuntimeSelection({ pi: load }, { agent: "pi", model: "", thinking: "" }, vi.fn());
  const ui = {
    report, remove: vi.fn(async (_path: string) => {}),
    attach: vi.fn(async (file: File) => ({ name: file.name, path: "a/" + file.name }))
  };
  const view = new EditorView({
    doc: "text", parent: document.body,
    extensions: [inlineAiEditorExtension({ inline, path: () => "n.md", report, runtime, ui })]
  });
  const session = inline.openCompose("n.md", 0);
  const input = () => view.dom.querySelector<HTMLTextAreaElement>(".miao-inline-input");
  const button = (selector: string) => view.dom.querySelector<HTMLButtonElement>(selector);
  return { inline, session, view, ui, report, input, button, dispose: () => { view.destroy(); view.dom.remove(); inline.dispose(); } };
}

it("collapses a typed /ai draft on close or Escape and restores it at the original spot", async () => {
  const app = fixture();
  const { inline, session, input, button } = app;
  try {
    await vi.waitFor(() => expect(input()).toBeTruthy());
    type(input()!, "保留最后一句");
    button(".miao-inline-cancel")!.click();
    await vi.waitFor(() => expect(input()).toBeNull());
    expect(inline.sessions.get(session.id)).toBe(session);
    expect(session).toMatchObject({ quiet: true, prompt: "保留最后一句", phase: "compose" });
    expect(button(".miao-inline-resume")?.textContent).toBe("继续写作");

    inline.openCompose("n.md", 0);
    await vi.waitFor(() => expect(input()?.value).toBe("保留最后一句"));
    expect(session.quiet).toBeFalsy();

    type(input()!, "保留最后一句，前面缩短");
    key(input()!, "Escape");
    await vi.waitFor(() => expect(input()).toBeNull());
    expect(session.prompt).toBe("保留最后一句，前面缩短");
    button(".miao-inline-resume")!.click();
    await vi.waitFor(() => expect(input()?.value).toBe("保留最后一句，前面缩短"));
  } finally { app.dispose(); }
});

it("still discards an empty /ai compose on close or Escape", async () => {
  const app = fixture();
  try {
    await vi.waitFor(() => expect(app.input()).toBeTruthy());
    key(app.input()!, "Escape");
    await vi.waitFor(() => expect(app.input()).toBeNull());
    expect(app.inline.sessions.has(app.session.id)).toBe(false);
    expect(app.button(".miao-inline-resume")).toBeNull();

    const again = app.inline.openCompose("n.md", 0);
    await vi.waitFor(() => expect(app.input()).toBeTruthy());
    expect(app.input()!.value).toBe("");
    app.button(".miao-inline-cancel")!.click();
    await vi.waitFor(() => expect(app.input()).toBeNull());
    expect(app.inline.sessions.has(again.id)).toBe(false);
  } finally { app.dispose(); }
});

it("keeps pasted images when collapsing /ai and restores them on reopen", async () => {
  const app = fixture();
  try {
    await vi.waitFor(() => expect(app.input()).toBeTruthy());
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { files: [new File(["1"], "note.png", { type: "image/png" })] } });
    app.input()!.dispatchEvent(paste);
    await vi.waitFor(() => expect(app.view.dom.querySelector(".miao-thumbnails.is-draft")).toBeTruthy());
    type(app.input()!, "照这张图改");
    app.button(".miao-inline-cancel")!.click();
    await vi.waitFor(() => expect(app.input()).toBeNull());
    expect(app.session.quiet).toBe(true);
    expect(app.session.media?.hasInput()).toBe(true);
    expect(app.ui.remove).not.toHaveBeenCalled();

    app.inline.openCompose("n.md", 0);
    await vi.waitFor(() => expect(app.input()?.value).toBe("照这张图改"));
    expect(app.view.dom.querySelector(".miao-thumbnails.is-draft")).toBeTruthy();
  } finally { app.dispose(); }
});

it("keeps the agent sentence after a conflict and returns to the discussion from the original location", async () => {
  const spoken = "我想用月台这个词，读起来更轻。";
  let note = "旅客走了，车站沉入夜色。";
  const report = vi.fn();
  const inline = new InlineAgent({
    read: async () => note, readTitle: async () => "n", renameTitle: vi.fn(),
    update: async (_, change) => { note = change(note); }
  }, async ({ base }) => {
    note = "人工改写了这一句。";
    return { status: "done", text: spoken, segments: [{ type: "text", text: spoken }], proposed: base.replace("车站", "月台") };
  }, new PresenceBoard(), report, () => ({ agent: "pi", model: "", thinking: "" }));
  const view = new EditorView({
    doc: note, parent: document.body,
    extensions: [inlineAiEditorExtension({ inline, path: () => "n.md", report })]
  });
  try {
    const session = inline.openCompose("n.md", { from: 0, to: note.length }, "", note);
    await vi.waitFor(() => expect(view.dom.querySelector(".miao-inline-input")).toBeTruthy());
    type(view.dom.querySelector<HTMLTextAreaElement>(".miao-inline-input")!, "改一下木椅这句");
    key(view.dom.querySelector(".miao-inline-input")!, "Enter");
    await vi.waitFor(() => expect(session.phase).toBe("conflict"));
    await vi.waitFor(() => expect(view.dom.querySelector(".miao-inline-live-body")?.textContent).toBe(spoken));
    expect(view.dom.querySelector(".miao-inline-progress")?.textContent).toContain("已保留草稿");
    expect(view.dom.querySelector(".miao-inline-keep, .miao-inline-take, .miao-inline-conflict")).toBeNull();
    expect(view.dom.querySelector(".miao-inline-input")).toBeTruthy();
    expect(note).toBe("人工改写了这一句。");

    view.dom.querySelector<HTMLButtonElement>(".miao-inline-cancel")!.click();
    await vi.waitFor(() => expect(view.dom.querySelector(".miao-inline-input")).toBeNull());
    expect(session.quiet).toBe(true);
    expect(session.messages.at(-1)?.text).toBe(spoken);
    const resume = await vi.waitFor(() => {
      const chip = view.dom.querySelector<HTMLButtonElement>(".miao-inline-resume");
      expect(chip?.textContent).toBe("继续讨论");
      return chip!;
    });
    resume.click();
    await vi.waitFor(() => expect(view.dom.querySelector(".miao-inline-live-body")?.textContent).toBe(spoken));
    expect(view.dom.querySelector(".miao-inline-input")).toBeTruthy();
    expect(session.quiet).toBeFalsy();
    expect(note).toBe("人工改写了这一句。");
    expect(report).not.toHaveBeenCalled();
  } finally { view.destroy(); view.dom.remove(); inline.dispose(); }
});

it("does not publish compose keystrokes after a collapsed draft is reopened", async () => {
  const board = new PresenceBoard();
  const inline = new InlineAgent(
    { read: async () => "text", update: vi.fn(), readTitle: async () => "n", renameTitle: vi.fn() },
    vi.fn(), board, vi.fn(), () => ({ agent: "pi", model: "", thinking: "" })
  );
  try {
    const session = inline.openCompose("n.md", 0);
    inline.updateCompose(session.id, "草稿");
    inline.cancelCompose(session.id);
    expect(session.quiet).toBe(true);
    inline.openCompose("n.md", 0);
    const paint = vi.fn();
    inline.subscribe(paint);
    inline.updateCompose(session.id, "草稿继续");
    inline.updateCompose(session.id, "草稿继续写");
    expect(paint).not.toHaveBeenCalled();
    expect(session.prompt).toBe("草稿继续写");
  } finally { inline.dispose(); board.dispose(); }
});

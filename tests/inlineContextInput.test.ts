/** @vitest-environment happy-dom */
import { EditorView } from "@codemirror/view";
import { expect, it, vi } from "vitest";
import type { DocJob, DocResult } from "../src/core/comments";
import { InlineAgent } from "../src/core/inlineAgent";
import { PresenceBoard } from "../src/core/presence";
import { inlineAiEditorExtension } from "../src/editor/inlineAiExtension";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";
import { vaultNoteSource } from "../src/ui/noteMention";

vi.mock("../src/ui/voiceRecorder", () => ({ hasLocalVoice: () => false, startVoiceRecording: vi.fn() }));

it("wires note mentions, folded documents and dictation into the inline composer", async () => {
  const report = vi.fn();
  const execute = vi.fn(({ request }: DocJob) => new Promise<DocResult>(resolve => {
    request.signal.addEventListener("abort", () => resolve({ status: "stopped", segments: [], text: "" }));
  }));
  const choice = { agent: "pi" as const, model: "", thinking: "" };
  const inline = new InlineAgent(
    { read: async () => "text", update: vi.fn(), readTitle: async () => "n", renameTitle: vi.fn() },
    execute, new PresenceBoard(), report, () => choice
  );
  const load = async () => ({ models: [], defaultEfforts: [] });
  const runtime = new RuntimeSelection({ pi: load, codex: load }, choice, vi.fn());
  const ui = { report, remove: vi.fn(async () => {}), attach: vi.fn(),
    notes: vaultNoteSource({ vault: { getMarkdownFiles: () => [{ path: "work/plan.md" }] } }) };
  const view = new EditorView({ doc: "text", parent: document.body,
    extensions: [inlineAiEditorExtension({ inline, path: () => "n.md", report, runtime, ui })] });
  const session = inline.openCompose("n.md", 0);
  const find = <T extends HTMLElement>(selector: string) => vi.waitFor(() => {
    const el = view.dom.querySelector<T>(selector);
    if (!el) throw new Error(selector);
    return el;
  });
  try {
    const area = await find<HTMLTextAreaElement>(".miao-inline-input");
    expect((await find(".miao-add-image")).getAttribute("aria-label")).toBe("添加图片或文档");
    area.focus();
    area.value = "@plan";
    area.setSelectionRange(5, 5);
    area.dispatchEvent(new Event("input", { bubbles: true }));
    (await find(".miao-note-option")).click();
    expect(area.value).toBe("[[work/plan.md]] ");

    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: { types: ["Files"], files: [new File(["@Codex"], "data.csv")] } });
    (await find(".miao-inline-body")).dispatchEvent(drop);
    expect((await find(".miao-inline-pastes .miao-quote-chip-label")).textContent).toBe("data.csv");
    expect(session.prompt).toContain("附件：data.csv");
    expect(view.dom.querySelector(".miao-recipient")).toBeNull();
    expect(ui.attach).not.toHaveBeenCalled();

    (await find(".miao-voice-button")).click();
    expect((await find(".miao-quote-hint")).textContent).toContain("系统听写帮助");
  } finally { view.destroy(); view.dom.remove(); inline.dispose(); }
});

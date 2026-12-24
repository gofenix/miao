/** @vitest-environment happy-dom */
import { EditorView } from "@codemirror/view";
import { expect, it, vi } from "vitest";
import { InlineAgent } from "../src/core/inlineAgent";
import { PresenceBoard } from "../src/core/presence";
import type { DocJob, DocResult } from "../src/core/comments";
import { inlineAiEditorExtension } from "../src/editor/inlineAiExtension";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";

const key = (input: HTMLElement, key: string, isComposing = false) =>
  input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, isComposing }));

function fixture() {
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
  const ui = { report, remove: vi.fn(async (_path: string) => {}),
    attach: vi.fn(async (file: File) => ({ name: file.name, path: "a/" + file.name })) };
  const mount = () => new EditorView({ doc: "text", parent: document.body,
    extensions: [inlineAiEditorExtension({ inline, path: () => "n.md", report, runtime, ui })] });
  const session = inline.openCompose("n.md", 0);
  const input = () => vi.waitFor(() => {
    const area = document.querySelector<HTMLTextAreaElement>(".miao-inline-input");
    if (!area) throw new Error("input missing");
    return area;
  });
  return { mount, session, inline, ui, execute, input };
}

it("completes a one-turn recipient and quotes the reply without rerouting the next message", async () => {
  const { mount, session, inline, execute, input } = fixture();
  const view = mount();
  try {
    const area = await input();
    area.focus();
    area.value = "@co";
    area.setSelectionRange(3, 3);
    area.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(document.querySelector(".miao-mention")?.textContent).toContain("@Codex"));
    key(area, "Enter", true);
    expect(area.value).toBe("@co");
    key(area, "Enter");
    await vi.waitFor(() => expect(document.querySelector(".miao-recipient")?.textContent).toContain("Codex"));
    expect(execute).not.toHaveBeenCalled();
    key(area, "Enter");
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    const job = execute.mock.calls[0]![0];
    expect(job.request.runtime?.agent).toBe("codex");
    expect(session.runtime.agent).toBe("pi");
    job.onLive({ text: "@Codex 建议", segments: [{ type: "text", text: "@Codex 建议" }] });
    await vi.waitFor(() => expect(document.querySelector(".miao-inline-live-body")).toBeTruthy());
    const reply = document.querySelector(".miao-inline-live-body")!;
    const range = document.createRange();
    range.selectNodeContents(reply);
    document.getSelection()?.addRange(range);
    reply.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    await vi.waitFor(() => expect(document.querySelector(".miao-quote-popup button")).toBeTruthy());
    document.querySelector<HTMLButtonElement>(".miao-quote-popup button")!.click();
    expect(area.value).toContain("> @Codex 建议");
    expect(document.activeElement).toBe(area);
    key(area, "Enter");
    expect(inline.queueOf(session.id)[0]?.runtime.agent).toBe("pi");
  } finally { view.destroy(); inline.dispose(); }
});

it("retains pasted images across widget remounts and sends or releases them exactly once", async () => {
  const { mount, session, inline, ui, execute, input } = fixture();
  let view = mount();
  const paste = (area: HTMLElement, name: string) => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { files: [new File(["1"], name, { type: "image/png" })] } });
    area.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  };
  try {
    let area = await input();
    paste(area, "1.png");
    key(area, "Enter");
    expect(execute).not.toHaveBeenCalled();
    view.destroy();
    view = mount();
    area = await input();
    await vi.waitFor(() => expect(document.querySelector(".miao-thumbnails.is-draft")).toBeTruthy());
    key(area, "Enter");
    await vi.waitFor(() => expect(execute.mock.calls[0]?.[0].request.images).toEqual(["a/1.png"]));
    await vi.waitFor(() => expect(document.querySelector(".miao-inline-stop")).toBeTruthy());
    paste(area, "2.png");
    await vi.waitFor(() => expect(document.querySelector(".miao-thumbnails.is-draft")).toBeTruthy());
    key(area, "Enter");
    const pending = inline.queueOf(session.id)[0]!;
    expect(pending.attachments?.[0]?.name).toBe("2.png");
    expect(inline.queuedAction(session.id, pending)).toBeUndefined();
    inline.cancelQueued(session.id, pending.id);
    expect(ui.remove).toHaveBeenCalledWith("a/2.png");
  } finally { view.destroy(); inline.dispose(); }
  expect(ui.remove).toHaveBeenCalledWith("a/1.png");
  expect(ui.remove).toHaveBeenCalledTimes(2);
});

it("copies the original multiline request and leaves selection events to the widget", async () => {
  const { mount, session, inline, execute, input } = fixture();
  const view = mount();
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  try {
    await input();
    const text = "请改写第一段。\n\n保留语气。";
    const pending = inline.send(session.id, text);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    inline.setExpanded(session.id, true);
    const asked = await vi.waitFor(() => {
      const el = view.dom.querySelector<HTMLElement>(".miao-inline-asked");
      expect(el?.textContent).toBe(text);
      return el!;
    });
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    asked.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(false);
    const copy = new ClipboardEvent("copy", { bubbles: true, cancelable: true });
    asked.dispatchEvent(copy);
    expect(copy.defaultPrevented).toBe(false);
    view.dom.querySelector<HTMLButtonElement>('[aria-label="复制消息"]')!.click();
    expect(write).toHaveBeenCalledWith(text);
    expect(view.state.doc.toString()).toBe("text");
    inline.stop(session.id);
    await pending;
  } finally { write.mockRestore(); view.destroy(); inline.dispose(); }
});

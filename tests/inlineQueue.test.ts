/** @vitest-environment happy-dom */
import { EditorView } from "@codemirror/view";
import { expect, it, vi } from "vitest";
import { InlineAgent } from "../src/core/inlineAgent";
import { PresenceBoard } from "../src/core/presence";
import type { DocJob, DocResult } from "../src/core/comments";
import { inlineAiEditorExtension } from "../src/editor/inlineAiExtension";

const key = (input: HTMLElement, key: string, options: KeyboardEventInit = {}) =>
  input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));

it("edits in place during streaming, steers, and keeps queued items accessible after stopping", async () => {
  const board = new PresenceBoard(), report = vi.fn(), steer = vi.fn(async (_: string) => {});
  let live!: DocJob["onLive"];
  const execute = vi.fn(({ request, onLive }: DocJob) => new Promise<DocResult>(resolve => {
    live = onLive;
    request.steering!.send = steer;
    request.signal.addEventListener("abort", () => resolve({ status: "stopped", segments: [], text: "" }));
  }));
  const inline = new InlineAgent(
    { read: async () => "text", update: vi.fn(), readTitle: async () => "n", renameTitle: vi.fn() },
    execute, board, report, () => ({ agent: "pi", model: "", thinking: "" })
  );
  const view = new EditorView({ doc: "text", parent: document.body,
    extensions: [inlineAiEditorExtension({ inline, path: () => "n.md", report })] });
  const input = (selector: string) => view.dom.querySelector<HTMLInputElement>(selector)!;
  const button = (selector: string) => view.dom.querySelector<HTMLButtonElement>(selector)!;
  const session = inline.openCompose("n.md", 0);
  const texts = () => inline.queueOf(session.id).map(item => item.text);
  try {
    const running = inline.send(session.id, "start");
    await vi.waitFor(() => expect(input(".miao-inline-follow-input")).toBeTruthy());
    const follow = input(".miao-inline-follow-input");
    follow.value = "one";
    key(follow, "Enter", { isComposing: true });
    expect(texts()).toEqual([]);
    key(follow, "Enter");
    await vi.waitFor(() => expect(button(".miao-queue-send")).toBeTruthy());
    key(follow, "Enter", { ctrlKey: true });
    await vi.waitFor(() => expect(texts()).toEqual([]));
    expect(steer).toHaveBeenCalledWith("one");
    follow.value = "front";
    key(follow, "Enter");
    inline.setRuntime(session.id, { agent: "agy" });
    for (const text of ["queued-a", "queued-b", "two"]) {
      follow.value = text;
      follow.dispatchEvent(new Event("input"));
      key(follow, "Enter", { metaKey: true });
    }
    expect(texts()).toEqual(["front", "queued-a", "queued-b", "two"]);
    await vi.waitFor(() => expect(view.dom.querySelectorAll(".miao-queue-item")).toHaveLength(2));
    expect(button(".miao-queue-send").title).toBe("立即补充到当前轮");
    follow.value = "pending";
    follow.setSelectionRange(0, 0);
    key(follow, "ArrowUp", { altKey: true });
    await vi.waitFor(() => expect(input(".miao-queue input")).toBeTruthy());
    const editing = input(".miao-queue input");
    expect(editing.value).toBe("two");
    editing.value = "changed";
    editing.setSelectionRange(1, 1);
    live({ text: "new", segments: [{ type: "text", text: "new" }] });
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(document.activeElement).toBe(editing);
    expect(editing.selectionStart).toBe(1);
    key(editing, "Enter", { isComposing: true });
    expect(texts()).toEqual(["front", "queued-a", "queued-b", "two"]);
    key(editing, "Enter");
    expect(texts()).toEqual(["front", "queued-a", "queued-b", "changed"]);
    await vi.waitFor(() => expect(input(".miao-queue input")).toBeNull());
    for (const text of ["queued-a", "queued-b"]) {
      await vi.waitFor(() => expect(view.dom.querySelectorAll(".miao-queue-item")[1]?.textContent).toContain(text));
      expect(view.dom.querySelectorAll<HTMLButtonElement>(".miao-queue-send")[1]?.disabled).toBe(true);
      view.dom.querySelectorAll<HTMLButtonElement>('[aria-label="移除待发送消息"]')[1]!.click();
    }
    inline.setRuntime(session.id, { agent: "pi" });
    await vi.waitFor(() => expect(view.dom.querySelectorAll(".miao-queue-item")[1]?.textContent).toContain("changed"));
    button('[aria-label="编辑待发送消息"]').click();
    await vi.waitFor(() => expect(input(".miao-queue input")).toBeTruthy());
    input(".miao-queue input").value = "discard";
    key(input(".miao-queue input"), "Escape");
    await vi.waitFor(() => expect(input(".miao-queue input")).toBeNull());
    key(follow, "Enter", { metaKey: true, shiftKey: true });
    await vi.waitFor(() => expect(texts()).toEqual(["changed"]));
    expect(follow.value).toBe("pending");
    follow.dispatchEvent(new Event("input"));
    key(follow, "Enter", { metaKey: true });
    await vi.waitFor(() => expect(follow.value).toBe(""));
    expect(steer.mock.calls).toEqual([["one"], ["front"], ["pending"]]);
    key(follow, "Enter", { ctrlKey: true });
    expect(texts()).toEqual(["changed"]);
    inline.stop(session.id);
    await running;
    await vi.waitFor(() => expect(button(".miao-queue-send").title).toBe("立即发送"));
    session.draft = { base: "a", current: "b", proposed: "c" };
    inline.updateCompose(session.id, "retry");
    await vi.waitFor(() => expect(button(".miao-queue-send").disabled).toBe(true));
    delete session.draft;
    inline.updateCompose(session.id, "");
    await vi.waitFor(() => expect(button(".miao-queue-send").disabled).toBe(false));
    button(".miao-queue-send").click();
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
    expect(execute.mock.calls[1]![0].request.prompt).toBe("changed");
    expect(texts()).toEqual([]);
    expect(report).not.toHaveBeenCalled();
  } finally {
    inline.stop(session.id);
    view.destroy();
    inline.dispose();
    board.dispose();
  }
});

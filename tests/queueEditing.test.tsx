/** @vitest-environment happy-dom */
import { EditorView } from "@codemirror/view";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import type { DocJob, DocResult } from "../src/core/comments";
import { InlineAgent } from "../src/core/inlineAgent";
import { PresenceBoard } from "../src/core/presence";
import type { Attachment } from "../src/core/types";
import { inlineAiEditorExtension } from "../src/editor/inlineAiExtension";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";
import { Composer } from "../src/ui/composer";
import { Queued, QueueMedia, type ComposerQueue } from "../src/ui/queued";
import { Draft } from "../src/ui/shared";

const host = document.createElement("div");
document.body.append(host);
afterEach(() => { act(() => render(null, host)); vi.restoreAllMocks(); });
const choice = { agent: "pi" as const, model: "", thinking: "" };
const file = (name: string) => new File(["x"], name, { type: "image/png" });
const actions = () => ({
  attach: vi.fn(async (next: File) => ({ path: "new/" + next.name, name: next.name })),
  remove: vi.fn(async (_path: string) => {}),
  report: vi.fn()
});
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

function queueOf(texts = ["a", "b", "c"]) {
  const queue: ComposerQueue = {
    items: texts.map(id => ({ id, text: id, runtime: choice, attachments: [] as Attachment[] })),
    action: () => "steer", promote: vi.fn(async () => {}), remove: vi.fn(), editableMedia: true,
    edit: vi.fn((id: string, text: string, attachments?: Attachment[]) => {
      const item = queue.items.find(entry => entry.id === id)!;
      item.text = text;
      if (attachments) item.attachments = attachments;
    }),
    move: vi.fn((id: string, target: string) => {
      const from = queue.items.findIndex(item => item.id === id), to = queue.items.findIndex(item => item.id === target);
      const [item] = queue.items.splice(from, 1);
      queue.items.splice(to, 0, item!);
    })
  };
  return queue;
}

function pointer(target: EventTarget, type: string, clientY: number) {
  act(() => { target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, clientY })); });
}

it("reorders rows by dragging the grip", () => {
  const queue = queueOf();
  const draw = () => act(() => render(<Queued queue={queue} editing={false} onEdit={vi.fn()} onPromote={vi.fn()} />, host));
  draw();
  const rows = [...host.querySelectorAll<HTMLElement>(".miao-queue-item")];
  rows.forEach((row, i) => { row.getBoundingClientRect = () => ({ top: i * 30, bottom: i * 30 + 30 }) as DOMRect; });
  const grip = rows[0]!.querySelector<HTMLElement>(".miao-queue-grip")!;
  expect(grip.querySelector("svg")?.getAttribute("width")).toBe("14");
  pointer(grip, "pointerdown", 10);
  pointer(document, "pointermove", 70);
  expect(rows[2]!.classList.contains("is-drop-after")).toBe(true);
  pointer(document, "pointerup", 70);
  expect(queue.move).toHaveBeenCalledExactlyOnceWith("a", "c");
  pointer(document, "pointerup", 70);
  expect(queue.move).toHaveBeenCalledOnce();
});

it("hides the grip while editing or for a single row and cancels cleanly", () => {
  const queue = queueOf();
  act(() => render(<Queued queue={queue} editing onEdit={vi.fn()} onPromote={vi.fn()} />, host));
  expect(host.querySelector(".miao-queue-grip")).toBeNull();
  act(() => render(<Queued queue={queueOf(["a"])} editing={false} onEdit={vi.fn()} onPromote={vi.fn()} />, host));
  expect(host.querySelector(".miao-queue-grip")).toBeNull();
  act(() => render(<Queued queue={queue} editing={false} onEdit={vi.fn()} onPromote={vi.fn()} />, host));
  pointer(host.querySelector(".miao-queue-grip")!, "pointerdown", 0);
  pointer(document, "pointercancel", 0);
  expect(host.querySelector(".is-dragging")).toBeNull();
  expect(queue.move).not.toHaveBeenCalled();
});

it("stages composer attachment edits until saved and discards them on cancel", async () => {
  const queue = queueOf(["a"]);
  queue.items[0]!.attachments = [{ path: "old.png", name: "old.png" }];
  const ui = actions(), draft = new Draft("draft");
  const runtime = new RuntimeSelection({ pi: vi.fn() }, choice, vi.fn());
  const draw = () => act(() => render(<Composer queue={queue} draft={draft} actions={ui} runtime={runtime} submit={vi.fn()} placeholder="输入" />, host));
  const click = (selector: string) => act(() => host.querySelector<HTMLButtonElement>(selector)!.click());
  const pick = async (name: string) => {
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { configurable: true, value: [file(name)] });
    act(() => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    await flush();
  };
  draw();
  click('[aria-label="编辑待发送消息"]');
  expect(host.querySelector(".miao-add-image")?.getAttribute("aria-label")).toBe("添加图片");
  click('[aria-label="移除 old.png"]');
  await pick("x.png");
  expect(ui.remove).not.toHaveBeenCalled();
  click('[aria-label="取消编辑"]');
  await flush();
  expect(ui.remove.mock.calls).toEqual([["new/x.png"]]);
  expect(queue.items[0]!.attachments).toEqual([{ path: "old.png", name: "old.png" }]);

  click('[aria-label="编辑待发送消息"]');
  click('[aria-label="移除 old.png"]');
  await pick("y.png");
  click('[aria-label="更新待发送消息"]');
  await flush();
  expect(queue.edit).toHaveBeenCalledExactlyOnceWith("a", "a", [{ path: "new/y.png", name: "y.png" }]);
  expect(ui.remove).toHaveBeenCalledOnce();
  expect(draft.attachments).toEqual([]);
  expect(draft.text).toBe("draft");
});

it("releases staged images when the edited row leaves the queue or the composer unmounts", async () => {
  const queue = queueOf(["a", "b"]);
  const ui = actions(), draft = new Draft();
  const runtime = new RuntimeSelection({ pi: vi.fn() }, choice, vi.fn());
  const draw = () => act(() => render(<Composer queue={queue} draft={draft} actions={ui} runtime={runtime} submit={vi.fn()} placeholder="输入" />, host));
  const paste = async (name: string) => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { files: [file(name)], getData: () => "" } });
    act(() => { host.querySelector(".miao-composer-input")!.dispatchEvent(event); });
    await flush();
  };
  draw();
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="编辑待发送消息"]')!.click());
  await paste("one.png");
  queue.items = queue.items.slice(1);
  draw();
  await flush();
  expect(ui.remove).toHaveBeenCalledWith("new/one.png");
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="取消编辑"]')!.click());
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="编辑待发送消息"]')!.click());
  await paste("two.png");
  act(() => render(null, host));
  await flush();
  expect(ui.remove).toHaveBeenCalledWith("new/two.png");
  expect(draft.attachments).toEqual([]);
});

it("releases an upload that finishes after the edit was discarded", async () => {
  let done!: (value: Attachment) => void;
  const ui = { ...actions(), attach: vi.fn(() => new Promise<Attachment>(resolve => { done = resolve; })) };
  const media = new QueueMedia("a", [], ui);
  const pending = media.attach([file("late.png")]);
  media.discard();
  done({ path: "late.png", name: "late.png" });
  await pending;
  expect(ui.remove).toHaveBeenCalledExactlyOnceWith("late.png");
});

it("edits inline queued attachments across remounts", async () => {
  const ui = actions();
  const execute = vi.fn(({ request }: DocJob) => new Promise<DocResult>(resolve => {
    request.signal.addEventListener("abort", () => resolve({ status: "stopped", segments: [], text: "" }));
  }));
  const board = new PresenceBoard();
  const inline = new InlineAgent({ read: async () => "text", update: vi.fn(), readTitle: async () => "n", renameTitle: vi.fn() },
    execute, board, ui.report, () => choice);
  const mount = () => new EditorView({ doc: "text", parent: document.body,
    extensions: [inlineAiEditorExtension({ inline, path: () => "n.md", report: ui.report, ui })] });
  let view = mount();
  const find = <T extends HTMLElement = HTMLButtonElement>(selector: string) => vi.waitFor(() => {
    const el = view.dom.querySelector<T>(selector);
    if (!el) throw new Error(selector);
    return el;
  });
  try {
    const session = inline.openCompose("n.md", 0);
    await find(".miao-inline-input");
    await inline.send(session.id, "start", undefined, true);
    await inline.send(session.id, "next", undefined, true, [{ path: "old.png", name: "old.png" }]);
    (await find('[aria-label="编辑待发送消息"]')).click();
    (await find('[aria-label="移除 old.png"]')).click();
    const picker = await find<HTMLInputElement>('input[type="file"]');
    Object.defineProperty(picker, "files", { configurable: true, value: [file("n.png")] });
    picker.dispatchEvent(new Event("change", { bubbles: true }));
    await find('[aria-label="移除 n.png"]');
    view.destroy(); view.dom.remove();
    view = mount();
    await find('[aria-label="移除 n.png"]');
    (await find(".miao-inline-edit-save")).click();
    expect(inline.queueOf(session.id)[0]!.attachments).toEqual([{ path: "new/n.png", name: "n.png" }]);
    expect(ui.remove.mock.calls).toEqual([["old.png"]]);
  } finally { view.destroy(); view.dom.remove(); inline.dispose(); board.dispose(); }
});

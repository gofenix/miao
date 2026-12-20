/** @vitest-environment happy-dom */
import { options, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { message, type Message } from "../src/core/types";
import { ChatView, type ChatProps } from "../src/ui/chat";
import { ReplyBody } from "../src/ui/reply";
import { Draft } from "../src/ui/shared";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";

vi.mock("../src/ui/composer", () => ({ Composer: () => null }));

it("redraws only the live reply over 36 frames and refreshes status, source and file undo", () => {
  const history = Array.from({ length: 240 }, (_, i): Message =>
    i % 2 ? { ...message("assistant", "reply " + i), status: "done" } : message("user", "ask " + i));
  const edit = { path: "one.md", before: "", after: "new", reverted: false };
  const old = history[1]!;
  old.changes = [{ path: edit.path, kind: "modify" }];
  old.fileUndo = [edit];
  const live = message("assistant", "");
  let publish!: () => void;
  const chat = {
    session: { id: "session", title: "test", messages: [...history, live] },
    active: { chatId: "session" } as { chatId: string } | undefined,
    queue: [], undoing: undefined as string | undefined,
    subscribe(fn: () => void) { publish = fn; return () => {}; }
  };
  const runtime = new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn());
  const host = document.createElement("div");
  const markdown = vi.fn((text: string, el: HTMLElement, source: string) => {
    el.textContent = text + " " + source;
    return () => el.remove();
  });
  const original = options.diffed;
  let renders = 0;
  options.diffed = vnode => {
    if (vnode.type === ReplyBody) renders++;
    original?.(vnode);
  };
  try {
    act(() => render(<ChatView chat={chat as unknown as ChatProps["chat"]} shape="expanded" setShape={vi.fn()}
      currentNote={() => ({ path: "note.md", title: "note" })} openFile={vi.fn()} draft={new Draft()}
      runtime={runtime} actions={{ markdown, attach: vi.fn(), remove: vi.fn(), report: vi.fn() }} />, host));
    const row = host.querySelector(".miao-message.assistant")!;
    expect(row.querySelector(".miao-message-label .miao-agent-icon")?.getAttribute("width")).toBe("16");
    expect(host.querySelector(".miao-message.user .miao-agent-icon")).toBeNull();
    const undo = () => row.querySelector<HTMLButtonElement>(".miao-change-undo");
    expect(undo()?.disabled).toBe(true);
    markdown.mockClear();
    renders = 0;
    for (let frame = 1; frame <= 36; frame++) {
      live.text = "frame " + frame;
      act(publish);
    }
    expect(renders).toBe(36);
    expect(markdown).not.toHaveBeenCalled();
    expect(host.querySelector(".miao-message:last-child")?.textContent).toContain("frame 36");
    live.status = "error";
    live.error = "failure";
    chat.active = undefined;
    act(publish);
    expect(markdown).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".miao-error")?.textContent).toBe("failure");
    expect(undo()?.disabled).toBe(false);
    chat.undoing = old.id;
    act(publish);
    expect(undo()?.disabled).toBe(true);
    edit.reverted = true;
    act(publish);
    expect(row.textContent).toContain("已撤销");
    expect(row.querySelector(".miao-change-jump")).toBeNull();
    old.sourcePath = "moved.md";
    act(publish);
    expect(row.textContent).toContain("reply 1 moved.md");
  } finally {
    options.diffed = original;
    act(() => render(null, host));
  }
});

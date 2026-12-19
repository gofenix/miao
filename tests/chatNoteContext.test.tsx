/** @vitest-environment happy-dom */
import type { MarkdownView } from "obsidian";
import { render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { VaultChat } from "../src/core/vaultChatRunner";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";
import { ChatView } from "../src/ui/chat";
import { Draft } from "../src/ui/shared";

it.each([
  ["selection", 4], ["cursor", 0], ["detached", 4], ["preview", 4], ["other split", 4], ["no view", 4]
] as const)("captures the attached editor only at send time (%s)", async (mode, end) => {
  const editor = {
    getValue: vi.fn(() => "before"),
    getCursor: vi.fn((when: string) => ({ line: 1, ch: when === "from" ? 0 : end })),
    posToOffset: ({ ch }: { ch: number }) => 4 + ch
  };
  const currentNoteView = vi.fn(() => mode === "no view" ? undefined : {
    file: { path: mode === "other split" ? "other.md" : "note.md" },
    getMode: () => mode === "preview" ? "preview" : "source", editor
  } as unknown as MarkdownView);
  const bind = vi.fn(async () => undefined);
  const execute = vi.fn(async () => {});
  const chat = new VaultChat(
    { list: async () => [], get: async () => undefined, save: async () => {}, delete: async () => [] },
    execute, vi.fn(), vi.fn(), undefined, bind
  );
  const host = document.createElement("div");
  const draft = new Draft();
  draft.set("请解释这里");
  const runtime = new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn());
  act(() => render(<ChatView chat={chat} shape="collapsed" setShape={vi.fn()} openFile={vi.fn()}
    currentNote={() => ({ path: "note.md", title: "note" })} currentNoteView={currentNoteView}
    draft={draft} runtime={runtime} actions={{ attach: vi.fn(), remove: vi.fn(), report: vi.fn() }} />, host));
  try {
    if (mode === "detached") act(() => host.querySelector<HTMLButtonElement>(".miao-note-context")!.click());
    expect(currentNoteView).not.toHaveBeenCalled();
    editor.getValue.mockReturnValue("未保存\nbody");
    await act(async () => {
      host.querySelector<HTMLButtonElement>(".miao-send")!.click();
      editor.getValue.mockReturnValue("later");
      await vi.waitFor(() => expect(chat.active).toBeUndefined(), { interval: 5 });
    });
    const capture = mode === "selection" || mode === "cursor";
    expect(currentNoteView).toHaveBeenCalledTimes(mode === "detached" ? 0 : 1);
    expect(editor.getValue).toHaveBeenCalledTimes(capture ? 1 : 0);
    expect(editor.getCursor).toHaveBeenCalledTimes(capture ? 2 : 0);
    expect(bind).toHaveBeenCalledWith(mode === "detached" ? undefined : {
      path: "note.md", title: "note",
      editor: capture ? { anchor: { from: 4, to: 4 + end, target: "body" }, snapshot: "未保存\nbody" } : undefined
    });
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ prompt: "请解释这里" }), expect.anything());
    expect(JSON.stringify(chat.session)).not.toContain("未保存");
  } finally {
    act(() => render(null, host));
    chat.dispose();
  }
});

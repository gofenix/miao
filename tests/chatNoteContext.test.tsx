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

it.each([
  ["pi", "same"], ["pi", "path"], ["codex", "selection"], ["claude", "snapshot"], ["pi", "detached"]
] as const)("checks the editor at direct %s steer time (%s)", async (agent, change) => {
  const choice = { agent, model: "chosen", thinking: "high" };
  const runtime = new RuntimeSelection({ [agent]: vi.fn() }, choice, vi.fn());
  const steer = vi.fn(async () => {});
  const chat = new VaultChat(
    { list: async () => [], get: async () => undefined, save: async () => {}, delete: async () => [] },
    async request => {
      if (agent !== "claude") request.steering!.send = steer;
      await new Promise<void>(resolve => request.signal.addEventListener("abort", () => resolve()));
    }, vi.fn(), vi.fn()
  );
  const original = { path: "a.md", title: "a", editor: { snapshot: "original", anchor: { from: 1, to: 3, target: "body" as const } } };
  chat.send("start", [], original, choice);
  await vi.waitFor(() => expect(chat.session?.messages.at(-1)?.role).toBe("assistant"), { interval: 1 });
  const draft = new Draft("follow-up"), host = document.createElement("div");
  document.body.append(host);
  let path = original.path, to = 3;
  const getValue = vi.fn(() => "original");
  const currentNoteView = () => ({
    file: { path }, getMode: () => "source",
    editor: { getValue, getCursor: (side: string) => side === "from" ? 1 : to, posToOffset: (n: number) => n }
  } as unknown as MarkdownView);
  act(() => render(<ChatView chat={chat} shape="collapsed" setShape={vi.fn()} openFile={vi.fn()}
    currentNote={() => ({ path, title: "note" })} currentNoteView={currentNoteView} draft={draft}
    runtime={runtime} actions={{ attach: vi.fn(), remove: vi.fn(), report: vi.fn() }} />, host));
  try {
    if (change === "path") path = "b.md";
    if (change === "selection") to = 4;
    if (change === "snapshot") getValue.mockReturnValue("unsaved");
    if (change === "detached") act(() => chat.toggleAttachNote());
    expect(getValue).not.toHaveBeenCalled();
    await act(async () => {
      host.querySelector(".miao-composer-input")!.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Enter", metaKey: true, bubbles: true
      }));
      getValue.mockReturnValue("later");
      await vi.waitFor(() => expect(draft.text).toBe(change === "same" ? "" : "follow-up"), { interval: 1 });
    });
    expect(getValue).toHaveBeenCalledTimes(change === "detached" ? 0 : 1);
    expect(chat.active?.abort.signal.aborted).toBe(false);
    if (change === "same") {
      expect(steer).toHaveBeenCalledWith("follow-up");
      expect(chat.queue).toEqual([]);
    } else {
      expect(steer).not.toHaveBeenCalled();
      expect(chat.queue).toHaveLength(0);
      getValue.mockReturnValue(change === "snapshot" ? "unsaved" : "original");
      await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="排队发送"]')!.click(); });
      expect(chat.queue).toHaveLength(1);
      expect(chat.queue[0]).toMatchObject({ text: "follow-up", runtime: choice, note: change === "detached" ? undefined : {
        path, editor: { anchor: { from: 1, to }, snapshot: change === "snapshot" ? "unsaved" : "original" }
      } });
      expect(chat.queuedAction(chat.queue[0]!.id)).toBe(agent === "claude" ? "restart" : undefined);
    }
  } finally {
    act(() => render(null, host));
    host.remove();
    chat.dispose();
  }
});

it.each(["照图改这里", ""])("resends %s with independent images and the original destination across tabs", async text => {
  const bind = vi.fn(async () => undefined);
  const chat = new VaultChat({ list: async () => [], get: async () => undefined, save: async () => {}, delete: async () => [] },
    async () => { throw Error("offline"); }, vi.fn(), vi.fn(), undefined, bind);
  const original = { path: "a.md", title: "A", editor: { snapshot: "abcd", anchor: { from: 1, to: 3, target: "body" as const } } };
  chat.send(text, [{path: "original", name: "pic.png"}], original);
  await vi.waitFor(() => expect(chat.active).toBeUndefined());
  const host = document.createElement("div"), draft = new Draft();
  document.body.append(host);
  const runtime = new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn());
  const duplicate = vi.fn(async () => ({path:"copy",name:"pic.png"}));
  act(() => render(<ChatView chat={chat} shape="expanded" setShape={vi.fn()} openFile={vi.fn()}
    currentNote={() => ({path:"b.md",title:"B"})} draft={draft} runtime={runtime}
    actions={{attach:vi.fn(), duplicate, remove:vi.fn(), report:vi.fn()}} />, host));
  try {
    await act(async () => { [...host.querySelectorAll("button")].find(b => b.textContent === "重新编辑问题")!.click(); });
    expect(draft.attachments[0]?.path).toBe("copy");
    expect(host.querySelector(".miao-note-context")!.textContent).toContain("a.md");
    await act(async () => { host.querySelector<HTMLButtonElement>(".miao-send")!.click(); });
    await vi.waitFor(() => expect(chat.active).toBeUndefined());
    expect(bind.mock.calls.at(-1)).toEqual([expect.objectContaining({path:"a.md", location:expect.objectContaining({from:1,to:3})})]);
    expect(chat.session!.messages.filter(m=>m.role==="user").map(m=>m.attachments?.[0]?.path)).toEqual(["original","copy"]);
    expect(JSON.stringify(chat.session)).not.toContain("abcd");
    expect(draft.target).toBeUndefined();
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="新建对话"]')!.click(); });
    expect(document.activeElement).toBe(host.querySelector(".miao-composer-input"));
  } finally { act(() => render(null,host)); host.remove(); chat.dispose(); }
});

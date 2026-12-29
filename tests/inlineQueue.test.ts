/** @vitest-environment happy-dom */
import { EditorView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";
import { expect, it, vi } from "vitest";
import { agentStatus } from "../src/core/types";
import { InlineAgent } from "../src/core/inlineAgent";
import { PresenceBoard } from "../src/core/presence";
import type { DocJob, DocResult } from "../src/core/comments";
import { focusInlineCompose, inlineAiEditorExtension } from "../src/editor/inlineAiExtension";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";

const key = (input: HTMLElement, key: string, options: KeyboardEventInit = {}) =>
  input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));

function type(input: HTMLTextAreaElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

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
  const input = (selector: string) => view.dom.querySelector<HTMLTextAreaElement>(selector)!;
  const button = (selector: string) => view.dom.querySelector<HTMLButtonElement>(selector)!;
  const session = inline.openCompose("n.md", 0);
  const texts = () => inline.queueOf(session.id).map(item => item.text);
  try {
    await vi.waitFor(() => expect(input(".miao-inline-input")).toBeTruthy());
    const follow = input(".miao-inline-input");
    type(follow, "start");
    key(follow, "Enter", { shiftKey: true });
    expect(execute).not.toHaveBeenCalled();
    key(follow, "Enter");
    await vi.waitFor(() => expect(button(".miao-inline-stop")).toBeTruthy());
    expect(button(".miao-inline-cancel")).toBeNull();
    expect(button(".miao-slash-toolbar")?.textContent).toContain("在想… · ");
    expect(button(".miao-inline-stop").closest(".miao-composer")).toBeTruthy();
    expect(view.dom.querySelector(".miao-follow-actions")).toBeNull();
    expect(view.dom.querySelector(".miao-composer .miao-composer-tools")).toBeTruthy();
    const onWaiting = execute.mock.calls[0]![0].request.onWaiting!;
    const clock = button(".miao-inline-clock .miao-elapsed");
    expect(clock).toBeTruthy();
    onWaiting(true);
    await vi.waitFor(() => expect(button(".miao-inline-clock").textContent).toContain("还在想…"));
    expect(button(".miao-inline-stop").disabled).toBe(false);
    expect(button(".miao-inline-clock .miao-elapsed")).toBe(clock);
    onWaiting(false);
    await vi.waitFor(() => expect(button(".miao-inline-clock").textContent).toContain("在想…"));
    expect(button(".miao-inline-progress-toggle")).toBeNull();
    live({ text: "answer", segments: [{ type: "thinking", text: "working" }, { type: "text", text: "answer" }] });
    await vi.waitFor(() => expect(view.dom.querySelector(".miao-inline-live-body")?.textContent).toBe("answer"));
    expect(button(".miao-inline-clock .miao-elapsed")).toBe(clock);
    live({ text: "answer", segments: [{ type: "thinking", text: "working" }, { type: "text", text: "answer" }], [agentStatus]: "Reading notes" });
    await vi.waitFor(() => expect(button(".miao-progress-name")?.textContent).toBe("Reading notes"));
    expect(button(".miao-inline-clock .miao-elapsed")).toBe(clock);
    expect(view.dom.querySelector(".miao-inline-work-content")).toBeNull();
    button(".miao-inline-progress-toggle").click();
    await vi.waitFor(() => expect(view.dom.querySelector(".miao-inline-work-content")?.textContent).toContain("working"));
    button(".miao-inline-progress-toggle").click();
    await vi.waitFor(() => expect(view.dom.querySelector(".miao-inline-work-content")).toBeNull());
    expect(input(".miao-inline-input")).toBe(follow);
    expect(follow.value).toBe("");
    type(follow, "one");
    key(follow, "Enter", { isComposing: true });
    expect(texts()).toEqual([]);
    key(follow, "Enter");
    await vi.waitFor(() => expect(button(".miao-queue-send")).toBeTruthy());
    key(follow, "Enter", { ctrlKey: true });
    await vi.waitFor(() => expect(texts()).toEqual([]));
    expect(steer).toHaveBeenCalledWith("one");
    type(follow, "front");
    key(follow, "Enter");
    inline.setRuntime(session.id, { agent: "agy" });
    for (const text of ["queued-a", "queued-b", "two"]) {
      type(follow, text);
      key(follow, "Enter", { metaKey: true });
      expect(follow.value).toBe(text);
      expect(report).toHaveBeenCalled();
      report.mockClear();
      key(follow, "Enter");
    }
    expect(texts()).toEqual(["front", "queued-a", "queued-b", "two"]);
    await vi.waitFor(() => expect(view.dom.querySelectorAll(".miao-queue-item")).toHaveLength(2));
    expect(button(".miao-queue-send").getAttribute("aria-label")).toBe("现在插话补充");
    type(follow, "pending");
    follow.setSelectionRange(0, 0);
    key(follow, "ArrowUp", { altKey: true });
    await vi.waitFor(() => expect(button(".miao-inline-edit-save")).toBeTruthy());
    const editing = input(".miao-inline-input");
    expect(editing).toBe(follow);
    expect(editing.value).toBe("two");
    type(editing, "changed");
    editing.setSelectionRange(1, 1);
    live({ text: "new", segments: [{ type: "text", text: "new" }] });
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(document.activeElement).toBe(editing);
    expect(editing.selectionStart).toBe(1);
    key(editing, "Enter", { isComposing: true });
    expect(texts()).toEqual(["front", "queued-a", "queued-b", "two"]);
    key(editing, "Enter");
    expect(texts()).toEqual(["front", "queued-a", "queued-b", "changed"]);
    await vi.waitFor(() => expect(follow.value).toBe("pending"));
    for (const text of ["queued-a", "queued-b"]) {
      await vi.waitFor(() => expect(view.dom.querySelectorAll(".miao-queue-item")[1]?.textContent).toContain(text));
      expect(view.dom.querySelectorAll<HTMLButtonElement>(".miao-queue-send")[1]?.disabled).toBe(true);
      view.dom.querySelectorAll<HTMLButtonElement>('[aria-label="移除待发送消息"]')[1]!.click();
    }
    inline.setRuntime(session.id, { agent: "pi" });
    await vi.waitFor(() => expect(view.dom.querySelectorAll(".miao-queue-item")[1]?.textContent).toContain("changed"));
    button('[aria-label="编辑待发送消息"]').click();
    await vi.waitFor(() => expect(button(".miao-inline-edit-save")).toBeTruthy());
    type(follow, "discard");
    key(follow, "Escape");
    await vi.waitFor(() => expect(follow.value).toBe("pending"));
    key(follow, "Enter", { metaKey: true, shiftKey: true });
    await vi.waitFor(() => expect(texts()).toEqual(["changed"]));
    expect(follow.value).toBe("pending");

    key(follow, "Enter", { metaKey: true });
    await vi.waitFor(() => expect(follow.value).toBe(""));
    expect(steer.mock.calls).toEqual([["one"], ["front"], ["pending"]]);
    await vi.waitFor(() => expect(view.dom.querySelector(".miao-inline-asked")?.textContent).toContain("pending"));
    inline.stop(session.id);
    expect(input(".miao-inline-input")).toBe(follow);
    await vi.waitFor(() => expect(button(".miao-queue-send").getAttribute("aria-label")).toBe("立即发送"));
    session.draft = { base: "a", current: "b", proposed: "c", block: { from: 0, to: 1 } };
    inline.setExpanded(session.id, true);
    await vi.waitFor(() => expect(button(".miao-queue-send").disabled).toBe(true));
    delete session.draft;
    inline.setExpanded(session.id, false);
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

function mountInline(extra: Extension = []) {
  const board = new PresenceBoard(), report = vi.fn();
  let note = "text";
  let finish!: (result: DocResult) => void;
  const execute = vi.fn((_job: DocJob) => new Promise<DocResult>(resolve => { finish = resolve; }));
  const inline = new InlineAgent({
    read: async () => note, update: async (_, change) => { note = change(note); },
    readTitle: async () => "n", renameTitle: vi.fn()
  }, execute, board, report, () => ({ agent: "pi", model: "", thinking: "" }), undefined, () => ["pi"]);
  const runtime = new RuntimeSelection({ pi: async () => ({ models: [], defaultEfforts: [] }) },
    { agent: "pi", model: "", thinking: "" }, vi.fn());
  const mount = () => new EditorView({ doc: note, parent: document.body,
    extensions: [extra, inlineAiEditorExtension({ inline, path: () => "n.md", report, runtime })] });
  let view = mount();
  const session = inline.openCompose("n.md", { from: 0, to: note.length });
  const find = <T extends HTMLElement = HTMLButtonElement>(selector: string) => view.dom.querySelector<T>(selector)!;
  return {
    inline, session, execute, report, find, input: () => find<HTMLTextAreaElement>(".miao-inline-input"),
    finish: (result: DocResult) => finish(result), note: () => note,
    remount: () => { view.destroy(); view.dom.remove(); view = mount(); },
    dispose: () => { view.destroy(); view.dom.remove(); inline.dispose(); board.dispose(); }
  };
}

it("keeps pointer and mouse events on the entire inline card out of CodeMirror", async () => {
  const handle = vi.fn(() => true);
  const app = mountInline(EditorView.domEventHandlers({ mousedown: handle, pointerdown: handle }));
  try {
    await vi.waitFor(() => expect(app.input()).toBeTruthy());
    type(app.input(), "start");
    key(app.input(), "Enter");
    await vi.waitFor(() => expect(app.execute).toHaveBeenCalledOnce());
    app.execute.mock.calls[0]![0].onLive({ text: "", segments: [{ type: "thinking", text: "working" }] });
    app.inline.setExpanded(app.session.id, true);
    await vi.waitFor(() => expect(app.find(".miao-trace-body")?.textContent).toBe("working"));
    const press = (target: Node) => {
      target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
    };
    press(app.find(".miao-inline-work-content"));
    press(app.find(".miao-trace-body").firstChild!);
    press(app.find(".miao-inline-block"));
    expect(handle).not.toHaveBeenCalled();
    press(app.find(".cm-line"));
    expect(handle).toHaveBeenCalledTimes(2);
  } finally { app.inline.stop(app.session.id); app.dispose(); }
});

it("aligns the inline composer with chat and recalls the last prompt from an empty box", async () => {
  const app = mountInline();
  const { input, find, execute, finish } = app;
  try {
    await vi.waitFor(() => expect(input()).toBeTruthy());
    expect(find(".miao-composer .miao-composer-tools .miao-runtime-selector")).toBeTruthy();
    expect(find(".miao-add-image")).toBeNull();
    expect(input().placeholder).toBe("和 Pi 一起写点什么…");
    type(input(), "first");
    key(input(), "Enter");
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    finish({ status: "done", text: "ok", segments: [] });
    await vi.waitFor(() => expect(input().placeholder).toBe("接着说，或补充一句…"));
    expect(input().value).toBe("");
    key(input(), "ArrowUp");
    expect(input().value).toBe("first");
    expect(app.report).not.toHaveBeenCalled();
  } finally { app.dispose(); }
});

it("retains unsent text and a stale queue edit across remounts and automatic dispatch, and lazily shows previous answers", async () => {
  const app = mountInline();
  const { inline, session, execute, find, input, finish } = app;
  try {
    await vi.waitFor(() => expect(input()).toBeTruthy());
    expect(document.activeElement).not.toBe(input());
    focusInlineCompose(session.id);
    expect(document.activeElement).toBe(input());
    type(input(), "first");
    key(input(), "Enter");
    await vi.waitFor(() => expect(find(".miao-inline-stop")).toBeTruthy());
    type(input(), "second");
    key(input(), "Enter");
    await vi.waitFor(() => expect(find(".miao-queue-item")).toBeTruthy());
    type(input(), "original draft");
    find('[aria-label="编辑待发送消息"]').click();
    await vi.waitFor(() => expect(input().value).toBe("second"));
    type(input(), "edited while running");
    app.remount();
    await vi.waitFor(() => expect(input()?.value).toBe("edited while running"));
    expect(document.activeElement).not.toBe(input());
    finish({ status: "done", text: "first answer", segments: [
      { type: "thinking", text: "internal" }, { type: "text", text: "first answer" }
    ] });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(find(".miao-inline-edit-save")?.disabled).toBe(true));
    expect(input().value).toBe("edited while running");
    key(input(), "Enter");
    expect(inline.queueOf(session.id)).toHaveLength(0);
    key(input(), "Escape");
    await vi.waitFor(() => expect(input().value).toBe("original draft"));
    const history = find<HTMLDetailsElement>(".miao-inline-history");
    expect(history.open).toBe(false);
    expect(find(".miao-inline-history-content")).toBeNull();
    history.open = true;
    history.dispatchEvent(new Event("toggle"));
    await vi.waitFor(() => expect(history.textContent).toContain("first answer"));
    expect(history.textContent).not.toContain("internal");
    expect(history.textContent).not.toContain("second");
    const entry = find(".miao-inline-history-entry");
    const area = input();
    finish({ status: "done", text: "second answer", segments: [] });
    await vi.waitFor(() => expect(find(".miao-inline-live-body")?.textContent).toBe("second answer"));
    expect(find(".miao-inline-block").textContent).not.toContain("已写入");
    expect(find(".miao-inline-history-entry")).toBe(entry);
    expect(input()).toBe(area);
    expect(input().value).toBe("original draft");
    focusInlineCompose(inline.openCompose("n.md", 0).id);
    expect(document.activeElement).toBe(area);
    expect(app.report).not.toHaveBeenCalled();
  } finally { app.dispose(); }
});

it("preserves rejected input, allows a direct follow-up on a saved draft and offers undo only after a real write", async () => {
  const app = mountInline();
  const { input, find, execute, finish } = app;
  try {
    await vi.waitFor(() => expect(input()).toBeTruthy());
    const area = input();
    type(area, "@Codex disabled");
    key(area, "Enter");
    await vi.waitFor(() => expect(app.report).toHaveBeenCalledTimes(1));
    expect(area.value).toBe("@Codex disabled");
    type(area, "change");
    key(area, "Enter");
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    type(area, "next");
    finish({ status: "stopped", text: "partial", proposed: "another", segments: [] });
    await vi.waitFor(() => expect(find(".miao-inline-cancel")?.title).toBe("收起写作"));
    expect(input()).toBe(area);
    expect(area.readOnly).toBe(false);
    expect(find(".miao-inline-cancel").disabled).toBe(false);
    expect(find(".miao-inline-send").disabled).toBe(false);
    expect(find(".miao-inline-keep, .miao-inline-take, .miao-inline-conflict")).toBeNull();
    expect(find(".miao-inline-undo")).toBeNull();
    expect(area.value).toBe("next");
    key(area, "Enter");
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
    expect(execute.mock.calls[1]![0].draft?.body).toBe("another");
    expect(app.note()).toBe("text");
    type(area, "still drafting");
    finish({ status: "done", text: "written", proposed: "changed", segments: [] });
    await vi.waitFor(() => expect(find(".miao-inline-undo")).toBeTruthy());
    expect(app.note()).toBe("changed");
    expect(area.value).toBe("still drafting");
    find(".miao-inline-undo").click();
    await vi.waitFor(() => expect(find(".miao-inline-undo")).toBeNull());
    expect(app.note()).toBe("text");
    expect(input()).toBe(area);
  } finally { app.dispose(); }
});

it("returns to the same session after reviewing and closing a completed write", async () => {
  const app = mountInline();
  const { inline, session, input, find, finish, execute } = app;
  try {
    await vi.waitFor(() => expect(input()).toBeTruthy());
    type(input(), "write");
    key(input(), "Enter");
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    finish({ status: "done", text: "written", proposed: "changed", segments: [
      { type: "thinking", text: "checked" }, { type: "text", text: "written" }
    ] });
    await vi.waitFor(() => expect(input()).toBeNull());
    inline.setExpanded(session.id, true);
    await vi.waitFor(() => expect(find(".miao-inline-work-content")?.textContent).toContain("checked"));
    find(".miao-inline-cancel").click();
    await vi.waitFor(() => expect(input()).toBeNull());
    expect(inline.sessions.get(session.id)).toBe(session);
    inline.setExpanded(session.id, true);
    await vi.waitFor(() => expect(input()).toBeTruthy());
    type(input(), "next instruction");
    find(".miao-inline-cancel").click();
    await vi.waitFor(() => expect(input()).toBeNull());
    inline.resumeCompose(session.id);
    await vi.waitFor(() => expect(input()?.value).toBe("next instruction"));
    expect(execute).toHaveBeenCalledOnce();
    expect(app.note()).toBe("changed");
  } finally { app.dispose(); }
});

it("collapses and reopens an older draft without writing or deleting it", async () => {
  const app = mountInline();
  try {
    app.inline.cancelCompose(app.session.id);
    app.inline.restorePersisted("old", { notePath: "n.md", base: "text", current: "text",
      proposed: "replaced", range: { from: 1, to: 2 }, prompt: "old" });
    await vi.waitFor(() => expect(app.find(".miao-inline-cancel")).toBeTruthy());
    expect(app.find(".miao-inline-take, .miao-inline-keep, .miao-inline-conflict")).toBeNull();
    app.find(".miao-inline-cancel").click();
    await vi.waitFor(() => expect(app.input()).toBeNull());
    app.inline.openCompose("n.md", 1);
    await vi.waitFor(() => expect(app.input()?.readOnly).toBe(false));
    expect(app.inline.sessions.get("old")).toBeUndefined();
    expect(app.note()).toBe("text");
  } finally { app.dispose(); }
});

it("restores the completed receipt on empty Escape or close before a follow-up is sent", async () => {
  const app = mountInline();
  const { inline, session, input, find, finish, execute } = app;
  try {
    await vi.waitFor(() => expect(input()).toBeTruthy());
    type(input(), "write");
    key(input(), "Enter");
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    finish({ status: "done", text: "written", proposed: "changed", segments: [] });
    await vi.waitFor(() => expect(session.quiet).toBe(true));
    const edit = session.editRecord;
    for (const draft of ["", "not sent"]) {
      inline.resumeCompose(session.id);
      await vi.waitFor(() => expect(input()).toBeTruthy());
      expect(find(".miao-inline-progress")).toBeNull();
      expect(find(".miao-inline-clock")).toBeNull();
      if (draft) { type(input(), draft); find(".miao-inline-cancel").click(); }
      else key(input(), "Escape");
      await vi.waitFor(() => expect(input()).toBeNull());
      expect(session.quiet).toBe(true);
      expect(session.editRecord).toBe(edit);
      expect(session.prompt).toBe("write");
      expect(session.inputDraft ?? "").toBe(draft);
    }
    expect(execute).toHaveBeenCalledOnce();
    expect(app.note()).toBe("changed");
  } finally { app.dispose(); }
});

it("reports a failed write instead of displaying the model's success claim", async () => {
  const app = mountInline();
  try {
    await vi.waitFor(() => expect(app.input()).toBeTruthy());
    type(app.input(), "write");
    key(app.input(), "Enter");
    await vi.waitFor(() => expect(app.execute).toHaveBeenCalledOnce());
    app.finish({ status: "done", text: "已写入", segments: [{ type: "text", text: "已写入" }], proposedTitle: "unexpected" });
    await vi.waitFor(() => expect(app.inline.sessions.get(app.session.id)?.phase).toBe("done"));
    expect(app.find(".miao-error")).toBeNull();
    expect(app.note()).toBe("text");
  } finally { app.dispose(); }
});

it("collapsing a conflict preserves queued messages and unsent instructions until explicit discard", async () => {
  const app = mountInline();
  const { inline, session, find, input } = app;
  try {
    await vi.waitFor(() => expect(input()).toBeTruthy());
    type(input(), "rewrite");
    key(input(), "Enter");
    await vi.waitFor(() => expect(app.execute).toHaveBeenCalledOnce());
    await inline.send(session.id, "queued", undefined, true);
    type(input(), "my unsent draft");
    app.finish({ status: "stopped", text: "partial", proposed: "new text", segments: [] });
    await vi.waitFor(() => expect(session.phase).toBe("conflict"));
    await vi.waitFor(() => expect(find(".miao-inline-cancel")?.title).toBe("收起写作"));
    find(".miao-inline-cancel").click();
    expect(inline.queueOf(session.id)[0]?.text).toBe("queued");
    await vi.waitFor(() => expect(find(".miao-inline-resume")).toBeTruthy());
    find(".miao-inline-resume").click();
    await vi.waitFor(() => expect(input()?.value).toBe("my unsent draft"));
    expect(session.draft?.proposed).toBe("new text");
    find(".miao-inline-cancel").click();
    await vi.waitFor(() => expect(find(".miao-inline-resume-discard")).toBeTruthy());
    find(".miao-inline-resume-discard").click();
    expect(inline.sessions.has(session.id)).toBe(false);
    expect(inline.queueOf(session.id)).toEqual([]);
  } finally { app.dispose(); }
});

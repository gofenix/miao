/** @vitest-environment happy-dom */
import { Text } from "@codemirror/state";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { Companion, type Finding } from "../src/core/companion";
import { InlineAgent } from "../src/core/inlineAgent";
import { PresenceBoard } from "../src/core/presence";
import { message, type ChatSession, type CommentEditRecord, type CommentThread, type Shape } from "../src/core/types";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";
import { ChatView, type ChatProps } from "../src/ui/chat";
import { Draft } from "../src/ui/shared";
import { loadPlugin } from "./pluginHost";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

function makeChatStub(session: ChatSession) {
  let listener: (() => void) | undefined;
  return {
    session,
    entries: [{ id: session.id, title: session.title, updatedAt: session.updatedAt }],
    active: undefined,
    queue: [] as { id: string; chatId: string; text: string; runtime: { agent: "pi"; model: string; thinking: string } }[],
    paused: new Set<string>(),
    queuedAction: () => "steer" as const,
    queuedReason: () => undefined,
    promoteQueued: async () => {},
    editQueued: () => {},
    cancelQueued: () => {},
    moveQueued: () => {},
    attachNote: true,
    subscribe(fn: () => void) { listener = fn; return () => { listener = undefined; }; },
    publish() { listener?.(); }
  };
}

function makeBoard() {
  const board = new Companion({
    save: vi.fn(),
    stamp: () => "1",
    run: vi.fn(async () => "结果"),
    report: vi.fn()
  });
  board.start();
  return board;
}

function mockBox(el: Element, rect: DOMRect) {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue(rect);
  vi.spyOn(el, "getClientRects").mockReturnValue({
    length: rect.width > 0 && rect.height > 0 ? 1 : 0,
    item: (i: number) => (i === 0 ? rect : null),
    [Symbol.iterator]: function* () { if (rect.width > 0 && rect.height > 0) yield rect; }
  } as unknown as DOMRectList);
}

it("routes active cat clicks directly to highest-priority unread without stealing focus", () => {
  const board = makeBoard();
  const jump = vi.fn();
  const checkVisible = vi.fn();
  const setShape = vi.fn();
  const reply = { ...message("assistant", "done"), status: "done" as const };
  const chat = makeChatStub({ id: "c1", title: "对话一", updatedAt: 1, messages: [reply] });
  const runtime = new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn());
  const host = document.createElement("div");
  const outside = document.createElement("button");
  document.body.append(outside, host);

  const draw = (shape: Shape) => {
    act(() => render(<ChatView
      chat={chat as unknown as ChatProps["chat"]}
      companion={{ board, jump, checkVisible }}
      shape={shape}
      setShape={setShape}
      currentNote={() => undefined}
      openFile={vi.fn()}
      draft={new Draft()}
      runtime={runtime}
      actions={{ markdown: vi.fn(() => () => {}), attach: vi.fn(), remove: vi.fn(), report: vi.fn() }}
    />, host));
  };

  try {
    board.add({ kind: "comment", path: "a.md", target: "t1", message: "m1", title: "评论冲突", attention: true });
    board.add({ kind: "chat", target: "c2", message: "m2", title: "另一对话" });

    // Minimized capsule with unread comment jumps directly without expanding chat.
    draw("minimized");
    outside.focus();
    act(() => host.querySelector<HTMLButtonElement>(".miao-capsule")!.click());
    expect(jump).toHaveBeenCalledTimes(1);
    expect(jump).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "comment", target: "t1", attention: true }));
    expect(setShape).not.toHaveBeenCalled();

    // Expanded header cat opens the activity panel so stale unread can be handled.
    draw("expanded");
    outside.focus();
    const composer = host.querySelector<HTMLElement>(".miao-chat-footer [contenteditable=true]")!;
    const composerFocus = vi.spyOn(composer, "focus");
    act(() => host.querySelector<HTMLButtonElement>(".miao-companion-button")!.click());
    expect(jump).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".miao-menu-host")?.textContent).toContain("评论冲突");
    expect(composerFocus).not.toHaveBeenCalled();
    act(() => [...document.querySelectorAll("button")].find(button => button.textContent === "都看过了")!.click());
    expect(board.hasUnread).toBe(false);
    if (document.querySelector(".miao-menu-host"))
      act(() => host.querySelector<HTMLButtonElement>(".miao-companion-button")!.click());

    // Companion panel unread items jump without focusing the session trigger.
    draw("expanded");
    act(() => host.querySelector<HTMLButtonElement>(".miao-companion-button")!.click());
    act(() => { board.add({ kind: "comment", path: "a.md", target: "t1", message: "m1", title: "评论冲突", attention: true }); });
    const trigger = host.querySelector<HTMLButtonElement>(".miao-session-trigger")!;
    const triggerFocus = vi.spyOn(trigger, "focus");
    const menuItem = [...document.querySelectorAll<HTMLButtonElement>(".miao-menu-item")]
      .find(b => b.textContent?.includes("评论冲突"))!;
    act(() => menuItem.click());
    expect(jump).toHaveBeenCalledTimes(2);
    expect(triggerFocus).not.toHaveBeenCalled();
  } finally {
    act(() => render(null, host));
    board.dispose();
  }
});

it("opens the follow-up watch report directly from both minimized and header cat clicks", () => {
  const board = makeBoard();
  const watch = board.create({
    paths: ["船期.md"], question: "检查末班船",
    runtime: { agent: "pi", model: "", thinking: "" },
    trigger: "change", days: 3, limit: 3
  });
  board.add({ kind: "watch", target: watch.id, path: "船期.md", title: watch.question }, "改为 19:15 开船");

  const jump = vi.fn();
  const chat = makeChatStub({ id: "c1", title: "对话", updatedAt: 1, messages: [] });
  const runtime = new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn());
  const host = document.createElement("div");
  document.body.append(host);

  let currentShape: Shape = "minimized";
  const draw = () => {
    act(() => render(<ChatView
      chat={chat as unknown as ChatProps["chat"]}
      companion={{ board, jump }}
      shape={currentShape}
      setShape={next => { currentShape = next; draw(); }}
      currentNote={() => undefined}
      openFile={vi.fn()}
      draft={new Draft()}
      runtime={runtime}
      actions={{ markdown: vi.fn(() => () => {}), attach: vi.fn(), remove: vi.fn(), report: vi.fn() }}
    />, host));
  };

  try {
    draw();
    expect(board.state).toBe("idle");
    expect(board.hasUnread).toBe(true);
    act(() => host.querySelector<HTMLButtonElement>(".miao-capsule")!.click());
    expect(currentShape).toBe("expanded");
    expect(jump).not.toHaveBeenCalled();
    const popover = document.querySelector(".miao-menu-host")!;
    expect(popover).toBeTruthy();
    expect(popover.textContent).toContain("改为 19:15 开船");
    const openDetails = [...popover.querySelectorAll("details")].filter(d => d.open);
    expect(openDetails.length).toBeGreaterThanOrEqual(3);
    expect(board.unread).toHaveLength(0);
    expect(board.state).toBe("idle");
  } finally {
    act(() => render(null, host));
    board.dispose();
  }
});

it("keeps collapsed unread jumps and watch focus, and shows the minimized queue badge", () => {
  const board = makeBoard();
  const jump = vi.fn();
  const chat = makeChatStub({ id: "c1", title: "对话", updatedAt: 1, messages: [] });
  chat.queue = [{ id: "q1", chatId: "c1", text: "排队", runtime: { agent: "pi", model: "", thinking: "" } }];
  const runtime = new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn());
  const host = document.createElement("div");
  document.body.append(host);
  const draw = (shape: Shape) => {
    act(() => render(<ChatView
      chat={chat as unknown as ChatProps["chat"]}
      companion={{ board, jump }}
      shape={shape}
      setShape={vi.fn()}
      currentNote={() => undefined}
      openFile={vi.fn()}
      draft={new Draft()}
      runtime={runtime}
      actions={{ markdown: vi.fn(() => () => {}), attach: vi.fn(), remove: vi.fn(), report: vi.fn() }}
    />, host));
  };
  try {
    board.add({ kind: "comment", path: "Gone.md", target: "missing", message: "m1", title: "失效评论" });
    draw("collapsed");
    act(() => host.querySelector<HTMLButtonElement>(".miao-companion-button")!.click());
    expect(jump).toHaveBeenCalledWith(expect.objectContaining({ kind: "comment", target: "missing" }));
    expect(document.querySelector(".miao-menu-host")).toBeNull();

    const watch = board.create({
      paths: ["船期.md"], question: "检查末班船",
      runtime: { agent: "pi", model: "", thinking: "" },
      trigger: "change", days: 3, limit: 3
    });
    board.markRepliesRead();
    board.add({ kind: "watch", target: watch.id, path: "船期.md", title: watch.question }, "改为 19:15 开船");
    draw("expanded");
    act(() => host.querySelector<HTMLButtonElement>(".miao-companion-button")!.click());
    expect(jump).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".miao-menu-host")?.textContent).toContain("改为 19:15 开船");

    draw("minimized");
    expect(host.querySelector(".miao-capsule .miao-queue-badge")).toBeTruthy();
    draw("collapsed");
    expect(host.querySelector(".miao-chat-header .miao-queue-badge")).toBeTruthy();
  } finally {
    act(() => render(null, host));
    board.dispose();
  }
});

it("triggers ChatView visibility checks on re-expand, background reply, and scroll only when current chat has unread", () => {
  const board = makeBoard();
  const checkVisible = vi.fn();
  const m1 = { ...message("assistant", "first"), status: "done" as const };
  const session: ChatSession = { id: "c1", title: "对话", updatedAt: 1, messages: [m1] };
  const chat = makeChatStub(session);
  const runtime = new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn());
  const host = document.createElement("div");
  document.body.append(host);

  const draw = (shape: Shape) => {
    act(() => render(<ChatView
      chat={chat as unknown as ChatProps["chat"]}
      companion={{ board, jump: vi.fn(), checkVisible }}
      shape={shape}
      setShape={vi.fn()}
      currentNote={() => undefined}
      openFile={vi.fn()}
      draft={new Draft()}
      runtime={runtime}
      actions={{ markdown: vi.fn(() => () => {}), attach: vi.fn(), remove: vi.fn(), report: vi.fn() }}
    />, host));
  };

  try {
    // No unread -> scroll must not trigger visibility checks.
    draw("expanded");
    expect(checkVisible).not.toHaveBeenCalled();
    act(() => { host.querySelector(".miao-chat-log")!.dispatchEvent(new Event("scroll")); });
    expect(checkVisible).not.toHaveBeenCalled();

    // Unread arrives while collapsed -> re-expanding triggers checkVisible.
    draw("collapsed");
    board.add({ kind: "chat", target: "c1", message: m1.id, title: "对话" });
    expect(checkVisible).not.toHaveBeenCalled();
    draw("expanded");
    expect(checkVisible).toHaveBeenCalledTimes(1);

    // Scrolling while unread exists triggers checkVisible.
    checkVisible.mockClear();
    act(() => { host.querySelector(".miao-chat-log")!.dispatchEvent(new Event("scroll")); });
    expect(checkVisible).toHaveBeenCalledTimes(1);

    // Background reply arriving in an already-expanded chat triggers checkVisible.
    board.seen(board.unread[0]!);
    checkVisible.mockClear();
    const bg = { ...message("assistant", "后台跟进"), status: "done" as const, background: true as const };
    session.messages.push(bg);
    act(() => {
      board.add({ kind: "chat", target: "c1", message: bg.id, title: "跟进" });
      chat.publish();
    });
    expect(checkVisible).toHaveBeenCalledTimes(1);
  } finally {
    act(() => render(null, host));
    board.dispose();
  }
});

it("naturally clears unread on chat re-expand, comment rail reopen, slash revisit, focus regain, and cleans up listeners", async () => {
  const Plugin = await loadPlugin();
  let focused = true;
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  let frameId = 1;
  const frames = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const id = frameId++;
    frames.set(id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
  const flushFrames = () => {
    for (let i = 0; i < 4 && frames.size; i++) {
      const batch = [...frames.entries()];
      frames.clear();
      for (const [, cb] of batch) cb(16);
    }
  };

  const host = new Plugin() as {
    app: { workspace: { detachLeavesOfType: () => void } };
    companion: Companion;
    chat: { session?: { id: string }; dispose: () => void };
    comments: { path?: string; threads: CommentThread[]; dispose: () => void };
    inline: InlineAgent;
    lastFile?: { path: string };
    shape: Shape;
    ackListening: boolean;
    syncAckListeners: () => void;
    scheduleAck: (followUp?: boolean) => void;
    reconcileCommentUnread: () => void;
    reconcileSlashUnread: () => void;
    isSignalVisible: (signal: Finding) => boolean;
    isSlashVisible: (id: string, path?: string) => boolean;
    findEditor: (path: string) => unknown;
    onunload: () => void;
  };
  host.app = { workspace: { detachLeavesOfType: vi.fn() } };
  const board = host.companion = new Companion({
    save: vi.fn(),
    stamp: () => "1",
    run: vi.fn(async () => "ok"),
    isVisible: s => host.isSignalVisible(s as Finding),
    report: vi.fn()
  });
  board.start();
  board.subscribe(() => {
    host.syncAckListeners();
    if (board.unread.length) host.scheduleAck(true);
  });
  host.shape = "minimized";
  host.chat = { session: { id: "c1" }, dispose: vi.fn() };
  host.comments = { path: "note.md", threads: [], dispose: vi.fn() };
  host.lastFile = { path: "note.md" };

  // Build chat DOM
  const chatRoot = document.createElement("div");
  chatRoot.className = "miao-chat";
  const chatLog = document.createElement("div");
  chatLog.className = "miao-chat-log";
  const chatMsg = document.createElement("article");
  chatMsg.setAttribute("data-miao-message", "chat-msg-1");
  chatLog.append(chatMsg);
  chatRoot.append(chatLog);
  document.body.append(chatRoot);
  mockBox(chatLog, new DOMRect(0, 0, 320, 400));
  mockBox(chatMsg, new DOMRect(0, 320, 320, 60));

  // No unread yet -> no listeners attached.
  host.syncAckListeners();
  expect(host.ackListening).toBe(false);

  // 1. Chat unread while minimized -> stays unread; listeners attach.
  board.add({ kind: "chat", target: "c1", message: "chat-msg-1", title: "对话" });
  expect(host.ackListening).toBe(true);
  flushFrames();
  expect(board.unread).toHaveLength(1);

  // Re-expand same chat -> naturally marked read, listeners detach!
  host.shape = "expanded";
  host.scheduleAck(true);
  flushFrames();
  expect(board.unread).toHaveLength(0);
  expect(host.ackListening).toBe(false);

  // 2. Chat unread while window unfocused -> stays unread until window focus regain.
  focused = false;
  board.add({ kind: "chat", target: "c1", message: "chat-msg-1", title: "对话" });
  flushFrames();
  expect(board.unread).toHaveLength(1);
  focused = true;
  window.dispatchEvent(new Event("focus"));
  flushFrames();
  expect(board.unread).toHaveLength(0);
  expect(host.ackListening).toBe(false);

  // 3. Comment rail collapsed (aria-hidden) -> stays unread; rail opened -> naturally marked read!
  const rail = document.createElement("div");
  rail.className = "miao-rail-scroll";
  rail.setAttribute("aria-hidden", "true");
  const commentMsgs = document.createElement("div");
  commentMsgs.className = "miao-comment-messages";
  const commentMsg = document.createElement("div");
  commentMsg.className = "miao-comment-message";
  commentMsg.setAttribute("data-miao-message", "cm-1");
  commentMsgs.append(commentMsg);
  rail.append(commentMsgs);
  document.body.append(rail);
  mockBox(rail, new DOMRect(0, 0, 280, 500));
  mockBox(commentMsgs, new DOMRect(0, 40, 280, 300));
  mockBox(commentMsg, new DOMRect(0, 100, 280, 50));

  board.add({ kind: "comment", path: "note.md", target: "t1", message: "cm-1", title: "评论" });
  flushFrames();
  expect(board.unread).toHaveLength(1);
  rail.removeAttribute("aria-hidden");
  host.scheduleAck(true);
  flushFrames();
  expect(board.unread).toHaveLength(0);

  // 4. Seeing a saved draft clears its reminder without resolving the draft.
  const editRecord: CommentEditRecord = { base: "a", proposed: "b", status: "conflict", autoMerged: false, reverted: false, addedLines: 1, removedLines: 1, diffLines: [] };
  const conflictReply = { ...message("assistant", "conflict"), id: "cm-conflict", editRecord };
  host.comments.threads = [{ id: "t-conf", anchor: { target: "body", quote: "a", prefix: "", suffix: "", offsetHint: 0, status: "anchored" }, messages: [conflictReply] }];
  commentMsg.setAttribute("data-miao-message", "cm-conflict");
  board.add({ kind: "comment", path: "note.md", target: "t-conf", message: "cm-conflict", title: "冲突", attention: true });
  flushFrames();
  expect(editRecord.status).toBe("conflict");
  expect(board.unread).toHaveLength(0);

  // 5. Quiet Slash write: visible via CM6 coordsAtPos -> isSlashVisible true; off-screen -> unread until scrolled into view.
  const presence = new PresenceBoard();
  const inline = host.inline = new InlineAgent(
    { read: async () => "hello", update: async () => {}, readTitle: async () => "note", renameTitle: vi.fn() },
    async () => ({ status: "done", text: "done", proposed: "hello", segments: [] }),
    presence, vi.fn(), () => ({ agent: "pi", model: "", thinking: "" })
  );
  const slashSession = inline.openCompose("note.md", { from: 0, to: 5 }, "", "hello");
  slashSession.phase = "done";
  slashSession.quiet = true;
  const cmDom = document.createElement("div");
  const scrollDom = document.createElement("div");
  scrollDom.className = "cm-scroller";
  cmDom.append(scrollDom);
  document.body.append(cmDom);
  mockBox(scrollDom, new DOMRect(0, 0, 600, 400));
  let coords = { top: 900, bottom: 930 };
  host.findEditor = () => ({
    cm: {
      dom: cmDom,
      scrollDOM: scrollDom,
      state: { doc: Text.of(["hello"]) },
      coordsAtPos: () => coords
    }
  });
  expect(host.isSlashVisible(slashSession.id, "note.md")).toBe(false);
  board.add({ kind: "slash", path: "note.md", target: slashSession.id, title: "AI 写作 · 已写入" });
  flushFrames();
  expect(board.unread).toHaveLength(1);

  // User scrolls editor so the written range enters viewport -> naturally marked read!
  coords = { top: 120, bottom: 150 };
  scrollDom.dispatchEvent(new Event("scroll", { bubbles: false }));
  flushFrames();
  expect(board.unread).toHaveLength(0);
  expect(host.ackListening).toBe(false);

  // 6. Reading an inline draft leaves it intact.
  slashSession.phase = "conflict";
  slashSession.quiet = false;
  board.add({ kind: "slash", path: "note.md", target: slashSession.id, title: "AI 写作 · 需处理", attention: true });
  flushFrames();
  expect(slashSession.phase).toBe("conflict");
  expect(board.unread).toHaveLength(0);

  // Unload cleans up listeners when unread still exists.
  board.add({ kind: "slash", path: "other.md", target: "s-other", title: "AI 写作 · 已写入" });
  expect(host.ackListening).toBe(true);
  host.onunload();
  expect(host.ackListening).toBe(false);
  inline.dispose();
  presence.dispose();
});

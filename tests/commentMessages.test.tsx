/** @vitest-environment happy-dom */
import { options, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { documentAnchor } from "../src/core/anchorEngine";
import { Comments } from "../src/core/comments";
import { message, type Message, type CommentThread } from "../src/core/types";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";
import { CommentCard } from "../src/ui/comments";
import { ReplyBody } from "../src/ui/reply";
import { Draft } from "../src/ui/shared";

const host = document.createElement("div");
const button = (selector: string, parent: ParentNode = host) => parent.querySelector<HTMLButtonElement>(selector)!;
afterEach(() => { act(() => render(null, host)); host.remove(); });

async function fixture(messages: Message[], compact = false) {
  const thread: CommentThread = { id: "discussion", messages, anchor: documentAnchor() };
  const comments = new Comments({
    get: async () => ({ id: "n", threads: [thread] }), save: vi.fn(), rename: vi.fn(), delete: vi.fn()
  }, { read: async () => "", update: vi.fn(), readTitle: vi.fn(), renameTitle: vi.fn() }, vi.fn(), vi.fn(), vi.fn());
  await comments.open("n.md");
  const runtime = new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn());
  const draft = new Draft();
  const ui = { runtime, comments, sendToAgent: false, remove: vi.fn(), quoteChat: vi.fn(), reveal: vi.fn(),
    draftFor: () => draft, actions: { attach: vi.fn(), remove: vi.fn(), report: vi.fn() } };
  document.body.append(host);
  const paint = (onActivate?: () => void) => render(<CommentCard ui={{ ...ui }} thread={thread}
    source="" compact={compact} onActivate={onActivate} />, host);
  const unsubscribe = comments.subscribe(() => paint());
  act(() => paint());
  return { thread, draft, comments, paint, dispose: () => { unsubscribe(); comments.dispose(); } };
}

it("keeps streamed work below the header and avoids re-rendering history, without missing status or reactions", async () => {
  const live = message("assistant", "");
  const history = Array.from({ length: 80 }, (_, index) => message("user", "question " + index));
  const { comments, thread, paint, dispose } = await fixture([...history, live]);
  const previous = options.diffed;
  let renders = 0;
  options.diffed = vnode => { if (vnode.type === ReplyBody) renders++; previous?.(vnode); };
  try {
    comments.active.set(thread.id, {} as never);
    act(() => paint());
    renders = 0;
    for (let i = 0; i < 36; i++) {
      live.text = "frame " + i;
      live.segments = [{ type: "tools", steps: [{ id: "t", name: "Read", input: "n.md", output: "ok" }] }, { type: "text", text: live.text }];
      act(() => paint());
    }
    expect(renders).toBe(36);
    const last = host.querySelector(".miao-comment-message:last-child")!;
    const header = last.querySelector(".miao-message-label")!;
    const fold = last.querySelector(".miao-message-label + .miao-turn-fold")!;
    expect(fold.getAttribute("data-status")).toBe("running");
    expect(header.querySelector("time")).toBeNull();
    expect(header.querySelector(".miao-work-toggle")).toBeNull();
    expect(fold.querySelector(".miao-turn-fold-head > time")).toBeTruthy();
    expect(last.querySelector(".miao-work-content")).toBeNull();
    act(() => button(".miao-work-toggle", fold).click());
    expect(fold.querySelector(".miao-work-content .miao-trace-summary")).toBeTruthy();
    expect(header.querySelector(".miao-message-actions .miao-copy-message")).toBeNull();
    expect(last.querySelector(".miao-markdown")?.textContent).toBe("frame 35");
    live.status = "stopped";
    act(() => paint());
    expect(fold.getAttribute("data-status")).toBe("stopped");
    expect(fold.querySelector(".miao-work-toggle")?.textContent).toContain("已停下");
    live.status = "error";
    live.error = "read failed";
    history[0]!.reactions = [{ emoji: "❤️", at: 1 }];
    act(() => paint());
    expect(fold.querySelector(".miao-work-toggle")?.textContent).toContain("未能完成");
    expect(last.querySelector(".miao-error")?.textContent).toBe("read failed");
    expect(host.querySelector(".miao-reactions")?.textContent).toBe("❤️");
  } finally { options.diffed = previous; comments.active.clear(); dispose(); }
});

it("opens a reaction picker, preserves selected emoji, and keeps edit and delete inside the menu", async () => {
  const { dispose } = await fixture([message("user", "question")]);
  try {
    const smile = button('[aria-label="表情回应"]');
    expect(document.querySelector(".miao-reaction-choices")).toBeNull();
    act(() => smile.click());
    expect(document.querySelectorAll(".miao-reaction-choices button")).toHaveLength(5);
    act(() => button('[aria-label="添加回应 👍"]', document).click());
    expect(document.querySelector(".miao-reaction-choices")).toBeNull();
    expect(host.querySelector(".miao-reactions")?.textContent).toBe("👍");
    act(() => smile.click());
    expect(button('.miao-reaction-choices [aria-label="取消回应 👍"]', document).getAttribute("aria-pressed")).toBe("true");
    act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(document.activeElement).toBe(smile);
    act(() => button('[aria-label="更多消息操作"]').click());
    expect(button('[aria-label="删除"]', document)).toBeTruthy();
    act(() => button('[aria-label="编辑"]', document).click());
    expect(host.querySelector<HTMLTextAreaElement>(".miao-comment-editor textarea")?.value).toBe("question");
  } finally { dispose(); }
});

it("hides answer tools on unselected cards and keeps a compact personal badge", async () => {
  const personal = message("user", "只给自己看");
  personal.personal = true;
  const reply = message("assistant", "一段足够长的回答，用来露出复制和引用");
  reply.status = "done";
  const { comments, dispose } = await fixture([personal, reply], true);
  try {
    expect(host.querySelector(".miao-comment-card.is-selected")).toBeNull();
    expect(host.querySelector(".miao-personal-note")?.textContent).toBe("仅自己可见");
    expect(host.querySelector(".miao-answer-tools, .miao-message-actions, .miao-composer-input")).toBeNull();
    act(() => comments.select("discussion"));
    expect(host.querySelector(".miao-comment-card.is-selected")).toBeTruthy();
    expect(host.querySelector(".miao-answer-tools")).toBeTruthy();
    // Selection from outside the card leaves focus where it was.
    expect(document.activeElement).not.toBe(host.querySelector(".miao-composer-input"));
  } finally { dispose(); }
});

it.each([".miao-message-label strong", ".miao-comment-preview", ".miao-comment-message + .miao-comment-message .miao-comment-preview",
  ".miao-comment-preview-meta", ".miao-comment-messages", ".miao-comment-head", ".miao-comment-card"])(
  "opens a compact comment for reply when clicking %s", async selector => {
    const reply = message("assistant", "已重写第三节。");
    reply.agent = "codex";
    reply.status = "done";
    const { comments, paint, dispose } = await fixture([reply, message("user", "谢谢")], true);
    try {
      const activate = vi.fn();
      act(() => paint(activate));
      act(() => host.querySelector<HTMLElement>(selector)!.click());
      expect(activate).toHaveBeenCalledOnce();
      expect(comments.selected).toBe("discussion");
      expect(document.activeElement).toBe(host.querySelector(".miao-composer-input"));
    } finally { dispose(); }
  }
);

it("keeps compact card controls and text selection independent of activation", async () => {
  const reply = message("assistant", "回答".repeat(120));
  reply.status = "done";
  reply.segments = [{ type: "thinking", text: "work" }, { type: "text", text: reply.text }];
  const { comments, draft, paint, dispose } = await fixture([reply], true);
  const selection = document.getSelection()!;
  try {
    const activate = vi.fn();
    act(() => paint(activate));
    act(() => button(".miao-comment-title").click());
    act(() => button('[aria-label="更多操作"]').click());
    expect(document.querySelector('[aria-label="复制评论链接"]')).toBeTruthy();
    act(() => button('[aria-label="更多操作"]').click());
    expect(activate).not.toHaveBeenCalled();
    const body = host.querySelector<HTMLElement>(".miao-comment-preview")!;
    const range = document.createRange();
    range.selectNodeContents(body);
    selection.removeAllRanges();
    selection.addRange(range);
    expect(selection.isCollapsed).toBe(false);
    act(() => { body.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 })); body.click(); });
    expect(comments.selected).toBeUndefined();
    expect(activate).not.toHaveBeenCalled();
    act(() => button('.miao-quote-popup [aria-label="引用"]', document).click());
    expect(comments.selected).toBe("discussion");
    expect(draft.chips[0]?.source).toMatchObject({ messageId: reply.id, threadId: "discussion" });
    expect(document.activeElement).toBe(host.querySelector(".miao-composer-input"));
  } finally { selection.removeAllRanges(); dispose(); }
});

it("skips compact controls during scroll and uses current callbacks, edited text and failure state", async () => {
  const first = message("user", "question"), last = message("assistant", "answer ".repeat(40));
  last.status = "done";
  last.segments = [{ type: "thinking", text: "work" }, { type: "text", text: last.text }, { type: "text", text: "more" }];
  const { paint, dispose } = await fixture([first, last], true);
  const previous = options.diffed;
  let renders = 0;
  options.diffed = vnode => { if (vnode.type === ReplyBody) renders++; previous?.(vnode); };
  try {
    const latest = host.querySelector<HTMLElement>(`.miao-comment-message[data-miao-message="${last.id}"] .miao-comment-preview`)!;
    expect(latest.textContent!.length).toBeLessThan(140);
    expect(latest.textContent!.endsWith("…")).toBe(true);
    for (let frame = 0; frame < 10; frame++) act(() => paint());
    expect(renders).toBe(0);
    first.text = "edited"; last.status = "error";
    act(() => paint());
    expect(host.textContent).toContain("edited");
    expect(host.querySelector('.miao-comment-preview-meta[data-status="error"]')?.textContent).toContain("未能完成");
    expect(renders).toBe(0);
    const activate = vi.fn();
    act(() => paint(activate));
    act(() => latest.click());
    expect(activate).toHaveBeenCalledOnce();
    expect(host.querySelector(".miao-reply-clamp, .miao-comment-preview")).toBeNull();
    const reply = host.querySelector(".miao-comment-message:last-child")!;
    expect(reply.querySelector(".miao-turn-fold + .miao-reply-segment")?.textContent).toBe(last.text.trim());
    expect(reply.querySelector(".miao-reply-segment ~ .miao-reply-segment")?.textContent).toBe("more");
    expect(reply.querySelector(".miao-work-toggle")?.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector(".miao-composer-input")).toBeTruthy();
  } finally { options.diffed = previous; dispose(); }
});

it("keeps the work divider above an edit-only comment", async () => {
  const reply = message("assistant", "");
  reply.status = "done";
  reply.segments = [{ type: "thinking", text: "检查" }];
  reply.editRecord = { status: "applied", base: "before", proposed: "after", autoMerged: false, reverted: false,
    addedLines: 1, removedLines: 1, diffLines: [] };
  const { dispose } = await fixture([reply], true);
  try {
    expect(host.querySelector(".miao-comment-preview-meta")?.textContent).toBe("已修改");
    expect(host.querySelector(".miao-edit-card, .miao-turn-fold")).toBeNull();
    act(() => host.querySelector<HTMLElement>(".miao-comment-preview-meta")!.click());
    expect(host.querySelector('.miao-turn-fold[data-has-body="true"]')).toBeTruthy();
    expect(host.querySelector(".miao-reply-segment")).toBeNull();
  } finally { dispose(); }
});

it("folds progress as the answer streams and only quotes the answer in this thread", async () => {
  const live = message("assistant", "准备中回答");
  live.segments = [{ type: "text", text: "准备中" }, { type: "tools", steps: [{ id: "a", name: "Read", input: "a.md" }] },
    { type: "text", text: "**回答**" }];
  const { comments, draft, paint, thread, dispose } = await fixture([message("user", "原问题"), live]);
  try {
    comments.active.set(thread.id, {} as never);
    act(() => paint());
    expect(host.textContent).not.toContain("准备中");
    expect(host.querySelector(".miao-reply-segment strong")?.textContent).toBe("回答");
    act(() => button(".miao-work-toggle").click());
    expect(host.querySelector(".miao-work-note")?.textContent).toBe("准备中");
    act(() => button(".miao-work-toggle").click());
    live.status = "done";
    comments.active.clear();
    comments.select(thread.id);
    act(() => paint());
    expect(host.textContent).not.toContain("准备中");
    const area = host.querySelector(".miao-composer-input")!;
    const up = () => act(() => { area.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp" })); });
    up();
    expect(draft.text).toBe("原问题");
    act(() => draft.clear());
    act(() => button('[aria-label="引用回答"]').click());
    up();
    expect(draft.text).toBe("");
    expect(draft.quotes).toEqual(["**回答**"]);
  } finally { comments.active.clear(); dispose(); }
});

it("keeps a filled comment open on Escape and only offers quote on selection", async () => {
  const { comments, draft, dispose } = await fixture([message("user", "原问题"), message("assistant", "可选中的回答")]);
  try {
    comments.select("discussion");
    const area = host.querySelector<HTMLElement>(".miao-composer-input")!;
    act(() => {
      area.replaceChildren(document.createTextNode("还没发"));
      area.dispatchEvent(new InputEvent("input", { bubbles: true }));
    });
    const keep = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { area.dispatchEvent(keep); });
    expect(keep.defaultPrevented).toBe(true);
    expect(comments.selected).toBe("discussion");
    expect(draft.text).toBe("还没发");
    const article = host.querySelector("[data-miao-message]")!;
    const range = document.createRange();
    range.selectNodeContents(article);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    act(() => { host.querySelector(".miao-comment-messages")!.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 })); });
    expect(document.querySelector('.miao-quote-popup [aria-label="引用"]')).toBeTruthy();
    expect(document.querySelector('.miao-quote-popup [aria-label="评论"]')).toBeNull();
  } finally { dispose(); }
});

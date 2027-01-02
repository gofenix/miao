/** @vitest-environment happy-dom */
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { documentAnchor } from "../src/core/anchorEngine";
import { Comments, type DocExecutor, type DocResult } from "../src/core/comments";
import { message, type CommentEditRecord, type CommentThread, type Message } from "../src/core/types";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";
import { CommentCard, DraftCard, plainPreview, type CommentUI } from "../src/ui/comments";
import { Draft } from "../src/ui/shared";

const host = document.createElement("div");
let cleanup = () => {};
afterEach(() => {
  cleanup(); cleanup = () => {};
  act(() => render(null, host)); host.remove();
  document.getSelection()?.removeAllRanges();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

const choice = { agent: "pi" as const, model: "", thinking: "" };
const done = (text: string, extra: Partial<Message> = {}): Message => ({ ...message("assistant", text), agent: "codex", status: "done", ...extra });
const edit = (status: CommentEditRecord["status"], extra: Partial<CommentEditRecord> = {}): CommentEditRecord => ({
  status, base: "before", proposed: "after", autoMerged: false, reverted: false, addedLines: 1, removedLines: 1, diffLines: [], ...extra
});
const thread = (id: string, messages: Message[], extra: Partial<CommentThread> = {}): CommentThread =>
  ({ id, messages, anchor: documentAnchor(), ...extra });

async function fixture(threads: CommentThread[], sendToAgent = true) {
  const run = vi.fn<DocExecutor>(async () => ({ status: "done", text: "好的", segments: [] }));
  const drafts = new Map<string, Draft>();
  const draftFor = (key: string) => { let d = drafts.get(key); if (!d) drafts.set(key, d = new Draft()); return d; };
  const comments = new Comments({
    get: async () => ({ id: "n", threads }), save: async () => {}, rename: vi.fn(), delete: vi.fn()
  }, { read: async () => "", update: vi.fn(), readTitle: async () => "n", renameTitle: vi.fn() }, run, vi.fn(), vi.fn(),
  key => { drafts.delete(key); }, key => !!drafts.get(key)?.text);
  await comments.open("n.md");
  const catalog = async () => ({ models: [], defaultEfforts: [] });
  const runtime = new RuntimeSelection({ pi: catalog, claude: catalog, codex: catalog }, choice, vi.fn());
  const ui: CommentUI = { runtime, comments, sendToAgent, remove: vi.fn(), quoteChat: vi.fn(), reveal: vi.fn(),
    peekDraft: key => drafts.get(key), draftFor, actions: { attach: vi.fn(), remove: vi.fn(), report: vi.fn() } };
  document.body.append(host);
  const paint = () => render(<>
    {comments.threads.map(t => <CommentCard key={t.id} ui={ui} thread={t} source="" compact onActivate={() => comments.selectInRail(t.id)} />)}
    {!comments.selected && <DraftCard ui={ui} />}
  </>, host);
  const off = comments.subscribe(paint);
  cleanup = () => { off(); comments.active.clear(); comments.dispose(); };
  act(paint);
  const card = (id: string) => host.querySelector<HTMLElement>(`[data-comment-id="${id}"]`)!;
  const open = (id: string) => act(() => card(id).querySelector<HTMLElement>(".miao-comment-preview")!.click());
  return { comments, run, ui, drafts, draftFor, card, open, repaint: () => act(() => comments.contentsEdited()) };
}

const input = (root: ParentNode = host) => root.querySelector<HTMLElement>(".miao-composer-input")!;
const sendTo = (root: ParentNode = host) => root.querySelector<HTMLInputElement>(".miao-comment-send input")!;
const type = (text: string) => act(() => {
  const area = input();
  area.replaceChildren(document.createTextNode(text));
  area.dispatchEvent(new InputEvent("input", { bubbles: true }));
});
const toggle = (checked: boolean) => act(() => {
  const box = sendTo();
  box.checked = checked;
  box.dispatchEvent(new Event("change", { bubbles: true }));
});
const key = (name: string) => act(async () => {
  input().dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
});
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });

it("summarizes a resting card with the first comment, latest plain reply, count and status", async () => {
  const q = await fixture([thread("a", [
    message("user", "这里应该从系统性的角度来思考。"),
    done("中间的回复"),
    message("user", "再展开一点"),
    done("准备中## 结论", { editRecord: edit("applied"), segments: [
      { type: "text", text: "准备中" },
      { type: "tools", steps: [{ id: "t", name: "Read", input: "n.md", output: "ok" }] },
      { type: "text", text: "## 结论\n\n已**重写**[第三节](https://example.com)。\n\n| 方面 | 做法 |\n| --- | --- |\n| 预防 | `自动` |" }
    ] })
  ])]);
  const card = q.card("a");
  expect(card.classList.contains("is-compact")).toBe(true);
  expect(card.querySelector(".miao-comment-head .miao-comment-title")).toBeTruthy();
  expect(card.querySelector(".miao-message-label strong")?.textContent).toBe("你");
  expect([...card.querySelectorAll(".miao-comment-messages .miao-comment-preview")].map(el => el.textContent))
    .toEqual(["这里应该从系统性的角度来思考。", "Codex：结论 已重写第三节。 方面 · 做法 预防 · 自动"]);
  expect(card.querySelector(".miao-comment-preview-meta")?.textContent).toBe("已修改 · 3 条回复");
  expect(card.querySelector(".miao-markdown, .miao-turn-fold, .miao-edit-card, table, .miao-composer-input")).toBeNull();
  expect(card.textContent).not.toMatch(/中间的回复|准备中/);

  q.open("a");
  expect(card.querySelectorAll(".miao-comment-message")).toHaveLength(4);
  expect(card.querySelector(".miao-fold-replies, .miao-comment-preview")).toBeNull();
  expect(card.querySelector("table")).toBeTruthy();
  expect(card.querySelector(".miao-edit-card")).toBeTruthy();
  expect(card.textContent).not.toContain("准备中");
  act(() => card.querySelector<HTMLButtonElement>(".miao-work-toggle")!.click());
  expect(card.querySelector(".miao-work-note")?.textContent).toBe("准备中");
  act(() => q.comments.select(undefined));
  q.open("a");
  expect(q.card("a").querySelector(".miao-work-content")).toBeNull();
});

it("keeps failures and conflicts discoverable on resting cards", async () => {
  const q = await fixture([
    thread("error", [message("user", "问"), done("", { status: "error", error: "读取失败" })]),
    thread("conflict", [message("user", "问"), done("改稿", { editRecord: edit("conflict") }), message("user", "我看看")]),
    thread("fixed", [message("user", "问"), done("改稿", { editRecord: edit("conflict") }), done("好了", { editRecord: edit("applied") })]),
    thread("undone", [message("user", "问"), done("改稿", { editRecord: edit("applied", { reverted: true }) })]),
    thread("single", [message("user", "备忘")])
  ]);
  const meta = (id: string) => q.card(id).querySelector<HTMLElement>(".miao-comment-preview-meta");
  expect(meta("error")?.dataset.status).toBe("error");
  expect(meta("error")?.textContent).toBe("未能完成 · 1 条回复");
  expect(q.card("error").textContent).toContain("Codex：读取失败");
  expect(meta("conflict")?.dataset.status).toBe("conflict");
  expect(meta("conflict")?.textContent).toBe("修改冲突 · 2 条回复");
  expect(meta("fixed")?.textContent).toBe("已修改 · 2 条回复");
  expect(meta("undone")?.textContent).toBe("已撤销 · 1 条回复");
  expect(meta("single")).toBeNull();
});

it("strips Markdown syntax but keeps ordinary punctuation", () => {
  expect(plainPreview("> 引用 *强调* 和 ~~删除~~\n- [x] 完成 [[笔记|别名]]\n```js\nlet a_b = 1\n```")).toBe("引用 强调 和 删除 完成 别名 let a_b = 1");
  expect(plainPreview("snake_case_name 与 2 * 3 * 4")).toBe("snake_case_name 与 2 * 3 * 4");
  expect(plainPreview("字".repeat(50), 10)).toBe("字".repeat(10) + "…");
});

it("shows a light running state while an agent works in a resting card", async () => {
  const q = await fixture([thread("a", [message("user", "问"), done("上一轮")], { runtimeChoice: choice })]);
  let finish!: (result: DocResult) => void;
  q.run.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  q.open("a");
  type("继续");
  await key("Enter");
  await settle();
  act(() => q.comments.select(undefined));
  act(() => q.run.mock.calls[0]![0].onLive({ text: "流式片段", segments: [{ type: "text", text: "流式片段" }] }));
  expect(q.card("a").querySelector('.miao-comment-preview-meta[data-status="running"]')?.textContent).toContain("Pi 正在处理");
  expect(q.card("a").textContent).not.toContain("流式片段");
  finish({ status: "done", text: "完成了", segments: [] });
  await settle();
  expect(q.card("a").textContent).toContain("Pi：完成了");
  expect(q.card("a").querySelector(".miao-comment-preview-meta")?.textContent).toBe("3 条回复");
});

function layout() {
  const size = { row: 100, view: 300 };
  const observers: (() => void)[] = [];
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: () => void) {}
    observe(el: Element) { if (el.classList.contains("miao-comment-messages")) observers.push(this.callback); }
    disconnect() {}
  });
  const rows = (el: Element) => [...el.querySelectorAll(".miao-comment-message")];
  const isPane = (el: Element) => el.classList.contains("miao-comment-messages");
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return isPane(this) ? size.view : 0; });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return isPane(this) ? rows(this).length * size.row : 0; });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const pane = this.parentElement;
    if (pane && isPane(pane) && this.classList.contains("miao-comment-message"))
      return new DOMRect(0, rows(pane).indexOf(this) * size.row - pane.scrollTop, 300, size.row);
    return new DOMRect(0, 0, 300, size.view);
  });
  const intoView = vi.spyOn(Element.prototype, "scrollIntoView");
  return { size, intoView, resize: () => act(() => observers.at(-1)!()) };
}
const scrollTo = (pane: HTMLElement, top: number) => act(() => { pane.scrollTop = top; pane.dispatchEvent(new Event("scroll")); });

it("follows new and streamed messages until the reader scrolls up, without scrolling outer containers", async () => {
  const view = layout();
  const t = thread("a", Array.from({ length: 6 }, (_, i) => message("user", "消息 " + i)), { runtimeChoice: choice });
  const q = await fixture([t]);
  host.scrollTop = 40;
  q.open("a");
  const pane = q.card("a").querySelector<HTMLElement>(".miao-comment-messages")!;
  expect(pane.scrollTop).toBe(300);

  let finish!: (result: DocResult) => void;
  q.run.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  type("继续");
  await key("Enter");
  await settle();
  expect(pane.scrollTop).toBe(500);
  const stream = (text: string) => act(() => q.run.mock.calls[0]![0].onLive({ text, segments: [] }));
  view.size.row = 110;
  stream("第一段");
  view.resize();
  expect(pane.scrollTop).toBe(580);

  scrollTo(pane, 200);
  view.size.row = 120;
  stream("第一段第二段");
  view.resize();
  expect(pane.scrollTop).toBe(200);
  finish({ status: "done", text: "答完", segments: [] });
  await settle();
  t.messages.push(done("后台跟进"));
  q.repaint();
  expect(pane.scrollTop).toBe(200);

  act(() => q.card("a").querySelector<HTMLButtonElement>(".miao-comment-jump")!.click());
  expect(pane.scrollTop).toBe(780);
  expect(q.card("a").querySelector(".miao-comment-jump")).toBeNull();
  t.messages.push(done("又一条"));
  q.repaint();
  expect(pane.scrollTop).toBe(900);

  // The scroll event has not been delivered yet when the next message lands.
  pane.scrollTop = 100;
  t.messages.push(done("再一条"));
  q.repaint();
  expect(pane.scrollTop).toBe(100);

  // Sending a reply of one's own returns to the end.
  toggle(false);
  type("我的回复");
  await key("Enter");
  await settle();
  expect(pane.scrollTop).toBe(12 * 120 - 300);
  expect(view.intoView).not.toHaveBeenCalled();
  expect(host.scrollTop).toBe(40);
  host.scrollTop = 0;
});

it("follows streamed growth without scanning every historical message", async () => {
  const view = layout();
  const t = thread("a", Array.from({ length: 8 }, (_, i) => message("user", "消息 " + i)), { runtimeChoice: choice });
  const q = await fixture([t]);
  q.open("a");
  const pane = q.card("a").querySelector<HTMLElement>(".miao-comment-messages")!;
  let finish!: (result: DocResult) => void;
  q.run.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  type("继续");
  await key("Enter");
  await settle();
  const rows = pane.querySelectorAll(".miao-comment-message").length;
  view.size.row = 110;
  act(() => q.run.mock.calls[0]![0].onLive({ text: "第一段", segments: [] }));
  view.resize();
  expect(pane.scrollTop).toBe(rows * 110 - 300);
  view.size.row = 130;
  act(() => q.run.mock.calls[0]![0].onLive({ text: "第一段第二段", segments: [] }));
  view.resize();
  expect(pane.scrollTop).toBe(rows * 130 - 300);
  finish({ status: "done", text: "答完", segments: [] });
  await settle();
});

it("opens a long latest reply at its beginning", async () => {
  const view = layout();
  view.size.row = 400;
  const q = await fixture([thread("a", [message("user", "问"), done("长回答")])]);
  q.open("a");
  const pane = q.card("a").querySelector<HTMLElement>(".miao-comment-messages")!;
  expect(pane.scrollTop).toBe(400);
  view.resize();
  expect(pane.scrollTop).toBe(400);
  expect(view.intoView).not.toHaveBeenCalled();
});

it("shows existing unsent drafts on resting cards without creating any", async () => {
  const q = await fixture(Array.from({ length: 8 }, (_, i) =>
    thread("t" + i, i % 2 ? [message("user", "问"), done("答")] : [message("user", "备忘")])));
  const hints = () => [...host.querySelectorAll('[data-status="draft"]')].map(el => el.closest<HTMLElement>("[data-comment-id]")!.dataset.commentId);
  expect(q.drafts.size).toBe(0);
  const create = vi.fn(q.draftFor);
  q.ui.draftFor = create;
  q.drafts.set("t0", new Draft("还没发"));
  q.drafts.set("t1", new Draft("   "));
  const quoted = new Draft();
  quoted.quote("引用的一段");
  q.drafts.set("t3", quoted);
  q.repaint();
  expect(hints()).toEqual(["t0", "t3"]);
  expect(q.card("t0").textContent).toContain("有未发出的草稿");

  delete q.ui.peekDraft;
  q.repaint();
  expect(hints()).toEqual([]);
  expect(create).not.toHaveBeenCalled();
  expect(q.drafts.size).toBe(3);

  q.ui.peekDraft = key => q.drafts.get(key);
  q.open("t2");
  expect([...q.drafts.keys()].sort()).toEqual(["t0", "t1", "t2", "t3"]);
  type("新写的草稿");
  act(() => q.comments.select(undefined));
  expect(hints()).toEqual(["t0", "t2", "t3"]);
  // Without peekDraft, only the draft this card already opened is known.
  delete q.ui.peekDraft;
  create.mockClear();
  q.repaint();
  expect(hints()).toEqual(["t2"]);
  expect(create).not.toHaveBeenCalled();
});

const click = (el: Element, detail = 1) => act(() => {
  el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
});

it.each([".miao-message-label > strong", ".miao-message-label > strong svg", ".miao-message-label",
  ".miao-comment-card", ".miao-comment-head", ".miao-comment-messages", ".miao-comment-message", ".miao-comment-footer"])(
  "focuses the reply box of an externally selected card when clicking %s", async selector => {
    const q = await fixture([thread("a", [message("user", "问"), done("答")])]);
    q.draftFor("a").set("草稿");
    act(() => q.comments.selectInRail("a"));
    expect(document.activeElement).not.toBe(input());
    click(host.querySelector(selector)!);
    expect(document.activeElement).toBe(input());
    expect(q.comments.selected).toBe("a");
    expect(q.draftFor("a").text).toBe("草稿");
  }
);

it("leaves body selection and buttons alone in an open card", async () => {
  const q = await fixture([thread("a", [message("user", "可选中的问题"), done("一段**加粗**的回答")])]);
  act(() => q.comments.selectInRail("a"));
  const find = (selector: string) => host.querySelector<HTMLElement>(selector)!;
  const selection = document.getSelection()!;
  const select = (el: Element) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
  };

  for (const selector of [".miao-prose", ".miao-user-body", ".miao-markdown", ".miao-markdown strong"]) {
    click(find(selector));
    click(find(selector), 2);
    expect(document.activeElement).not.toBe(input());
  }
  select(find(".miao-prose"));
  click(find(".miao-prose"), 2);
  // A drag that ends over empty space reports the common ancestor as its target.
  click(find(".miao-comment-messages"));
  click(find(".miao-message-label > strong"));
  expect(document.activeElement).not.toBe(input());
  expect(selection.isCollapsed).toBe(false);
  expect(selection.getRangeAt(0).toString()).toBe("可选中的问题");
  selection.removeAllRanges();

  click(find(".miao-comment-title"));
  expect(q.ui.reveal).toHaveBeenCalledWith("a");
  click(find('[aria-label="更多消息操作"]'));
  expect(find('[aria-label="更多消息操作"]').getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).not.toBe(input());
  click(find('[aria-label="更多消息操作"]'));
  click(find(".miao-message-label > strong"));
  expect(document.activeElement).toBe(input());
});

it("keeps a save-only choice with its draft across card switches", async () => {
  const q = await fixture([
    thread("a", [message("user", "@Claude 旧问题"), done("答")], { runtimeChoice: choice }),
    thread("b", [message("user", "另一条")], { runtimeChoice: choice })
  ]);
  q.open("a");
  expect(sendTo().checked).toBe(true);
  toggle(false);
  type("只留给自己");
  q.open("b");
  expect(sendTo(q.card("b")).checked).toBe(true);
  expect(q.card("a").querySelector(".miao-comment-preview-meta")?.textContent).toContain("有未发出的草稿");
  q.open("a");
  expect(input().textContent).toBe("只留给自己");
  expect(sendTo().checked).toBe(false);

  await key("ArrowUp");
  expect(q.draftFor("a").text).toBe("@Claude 旧问题");
  q.open("b");
  q.open("a");
  expect(q.draftFor("a").text).toBe("只留给自己");
  expect(sendTo().checked).toBe(false);

  await key("Enter");
  await settle();
  expect(q.run).not.toHaveBeenCalled();
  expect(q.comments.threads[0]!.messages.at(-1)).toMatchObject({ text: "只留给自己", personal: true });
});

it("keeps an opt-in send choice and still lets @mentions win over save-only", async () => {
  const q = await fixture([
    thread("a", [message("user", "备忘")], { personal: true }),
    thread("b", [message("user", "问")], { runtimeChoice: choice })
  ]);
  q.open("a");
  expect(sendTo().checked).toBe(false);
  toggle(true);
  type("帮我看看");
  q.open("b");
  toggle(false);
  type("@Claude 改一下");
  expect(sendTo().checked).toBe(true);
  q.open("a");
  expect(sendTo().checked).toBe(true);
  await key("Enter");
  await settle();
  expect(q.run.mock.calls[0]![0].request.runtime?.agent).toBe("pi");
  q.open("b");
  expect(sendTo().checked).toBe(true);
  await key("Enter");
  await settle();
  expect(q.run.mock.calls[1]![0].request.runtime?.agent).toBe("claude");
});

it("restores the delivery choice of a parked new draft and defaults fresh drafts from settings", async () => {
  const q = await fixture([thread("a", [message("user", "问")])], true);
  act(() => q.comments.startDraft(documentAnchor()));
  const parked = q.comments.draft!.key;
  expect(sendTo().checked).toBe(true);
  toggle(false);
  type("新备忘");
  q.open("a");
  act(() => q.comments.select(undefined));
  expect(sendTo().checked).toBe(false);
  act(() => q.comments.dismissDraft());
  act(() => q.comments.startDraft({ quote: "别处", prefix: "", suffix: "", offsetHint: 0, status: "anchored" }));
  expect(sendTo().checked).toBe(true);
  act(() => q.comments.restoreParked(parked));
  expect(input().textContent).toBe("新备忘");
  expect(sendTo().checked).toBe(false);
  await key("Enter");
  await settle();
  expect(q.run).not.toHaveBeenCalled();
  expect(q.comments.threads.at(-1)).toMatchObject({ personal: true });
});

it("still queues follow-ups after switching away and back", async () => {
  const q = await fixture([thread("a", [message("user", "备忘")], { personal: true }), thread("b", [message("user", "问")])]);
  q.run.mockImplementationOnce(({ request }) => new Promise(resolve => {
    request.signal.addEventListener("abort", () => resolve({ status: "stopped", text: "", segments: [] }));
  }));
  q.open("a");
  toggle(true);
  type("第一问");
  q.open("b");
  q.open("a");
  await key("Enter");
  await settle();
  type("第二问");
  q.open("b");
  q.open("a");
  await key("Enter");
  await settle();
  expect(q.comments.queues.get("a")?.map(item => item.text)).toEqual(["第二问"]);
  expect(q.card("a").querySelector(".miao-queue")?.textContent).toContain("第二问");
  act(() => q.comments.select(undefined));
  expect(q.card("a").querySelector(".miao-comment-preview-meta")?.textContent).toContain("1 条待发送");
  act(() => q.comments.stop("a"));
  await settle();
});

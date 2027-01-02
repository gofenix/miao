/** @vitest-environment happy-dom */
import { readFileSync } from "node:fs";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { documentAnchor } from "../src/core/anchorEngine";
import { Comments } from "../src/core/comments";
import { message, type CommentThread, type Message } from "../src/core/types";
import { destroyInlineProgress, syncInlineProgress } from "../src/editor/inlineProgress";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";
import { ChatView, type ChatProps } from "../src/ui/chat";
import { CommentCard } from "../src/ui/comments";
import { MarkdownBlock, ReplyBody } from "../src/ui/reply";
import { Draft, type UIActions } from "../src/ui/shared";
import { PreviewMarkdown, splitBlocks, StreamMarkdown } from "../src/ui/streamMarkdown";

const hosts: HTMLElement[] = [];
function host() {
  const el = document.body.appendChild(document.createElement("div"));
  hosts.push(el);
  return el;
}
const actions = (extra: Partial<UIActions> = {}): UIActions => ({ attach: vi.fn(), remove: vi.fn(), report: vi.fn(), ...extra });
afterEach(() => {
  for (const el of hosts.splice(0)) { act(() => render(null, el)); el.remove(); }
  document.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function md(text: string, open?: UIActions["openLink"]) {
  const el = host();
  act(() => render(<PreviewMarkdown text={text} source="src.md" open={open} />, el));
  return el;
}

const SAMPLE = [
  "# 标题", "",
  "| 名称 | 数量 |", "| :--- | ---: |", "| [[笔记]] | 2 |", "",
  "- 一", "  - 二", "    1. 三", "- 四", "",
  "> 引用 **重点**", "> - 列表", "",
  "```js", "const a = 1;", "", "return a;", "```", "",
  "结尾"
].join("\n");

it("previews tables, nested lists, quotes and code blocks containing blank lines", () => {
  const el = md(SAMPLE);
  expect(el.querySelector("h1")?.textContent).toBe("标题");
  expect([...el.querySelectorAll(".miao-table td")].map(c => c.textContent)).toEqual(["笔记", "2"]);
  expect(el.querySelector("ul > li > ul > li > ol > li")?.textContent).toBe("三");
  expect(el.querySelector("blockquote strong")?.textContent).toBe("重点");
  expect(el.querySelector("blockquote li")?.textContent).toBe("列表");
  expect(el.querySelectorAll("pre")).toHaveLength(1);
  expect(el.querySelector("pre code")?.textContent).toBe("const a = 1;\n\nreturn a;");
  expect(el.querySelector(".miao-input-code.is-keyword")?.textContent).toBe("const");
});

it("keeps fences and loose lists whole when splitting blocks", () => {
  expect(splitBlocks("- a\n\n- b\n\nend").map(b => b.text)).toEqual(["- a\n\n- b", "end"]);
  const [, code] = splitBlocks("前言\n\n```py\nx = 1\n\n# 不是标题");
  expect(code?.code).toEqual({ lang: "py", body: "x = 1\n\n# 不是标题", open: true });
});

it("copies code from an icon-only button", async () => {
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  const button = md("```\nhello\n```").querySelector<HTMLButtonElement>(".miao-code > button.miao-code-copy")!;
  expect(button.querySelector("svg")?.getAttribute("width")).toBe("14");
  expect(button.textContent).toBe("");
  act(() => button.click());
  await vi.waitFor(() => expect(button.classList.contains("is-copied")).toBe(true));
  expect(write).toHaveBeenCalledWith("hello");
});

it("routes wikilinks to the host and refuses unsafe markup and schemes", () => {
  const open = vi.fn();
  const el = md("[[目录/笔记|看这里]] [相对](other.md) [坏](javascript:alert) [好](https://example.com)\n\n<img src=x onerror=alert(1)>", open);
  el.querySelectorAll<HTMLButtonElement>(".miao-inline-link").forEach(link => link.click());
  expect(open.mock.calls).toEqual([["目录/笔记", "src.md"], ["other.md", "src.md"]]);
  expect(el.querySelector("img")).toBeNull();
  expect(el.textContent).toContain("<img src=x onerror=alert(1)>");
  expect([...el.querySelectorAll("a")].map(a => a.getAttribute("href"))).toEqual(["https://example.com"]);
});

it("formats replies beyond 16k characters", () => {
  const el = host();
  const text = Array.from({ length: 600 }, (_, i) => `**段落 ${i}** 这是一段足够长的流式回复内容。`).join("\n\n");
  expect(text.length).toBeGreaterThan(16384);
  act(() => render(<MarkdownBlock live text={text} source="" actions={actions()} />, el));
  expect(el.querySelector(".miao-prose")).toBeNull();
  expect(el.querySelectorAll(".miao-stream strong")).toHaveLength(600);
});

it("renders settled blocks with the host and throttles the tail without dropping the last frame", () => {
  vi.useFakeTimers();
  try {
    const el = host();
    const ready: (() => void)[] = [];
    const markdown = vi.fn((text: string, target: HTMLElement, _: string, done?: () => void) => {
      target.textContent = "H:" + text;
      ready.push(done!);
      return () => {};
    });
    const ui = actions({ markdown });
    const draw = (text: string) => act(() => render(<StreamMarkdown host text={text} source="" actions={ui} />, el));
    const visible = () => [...el.querySelectorAll<HTMLElement>(".miao-chunk")].map(c =>
      [...c.querySelectorAll<HTMLElement>(":scope > :not([hidden])")].map(n =>
        n.classList.contains("markdown-rendered") ? n.querySelector(":scope > :not([hidden])")?.textContent : n.textContent).join(""));
    draw("**一**\n\n二");
    expect(markdown).toHaveBeenCalledOnce();
    expect(markdown.mock.calls[0]![0]).toBe("**一**");
    expect(visible()).toEqual(["一", "二"]);
    act(() => ready.shift()!());
    expect(visible()).toEqual(["H:**一**", "二"]);
    draw("**一**\n\n二三");
    draw("**一**\n\n二三四");
    expect(markdown).toHaveBeenCalledOnce();
    act(() => { vi.advanceTimersByTime(200); });
    expect(markdown).toHaveBeenCalledTimes(2);
    expect(markdown.mock.calls[1]![0]).toBe("二三四");
    act(() => ready.shift()!());
    draw("**一**\n\n二三四五");
    act(() => { vi.advanceTimersByTime(200); });
    expect(visible()).toEqual(["H:**一**", "H:二三四"]);
    act(() => ready.shift()!());
    expect(visible()).toEqual(["H:**一**", "H:二三四五"]);
    draw("**一**\n\n二三四五\n\n```js\nconst a");
    act(() => { vi.advanceTimersByTime(200); });
    expect(markdown).toHaveBeenCalledTimes(3);
    const pre = el.querySelector("pre");
    draw("**一**\n\n二三四五\n\n```js\nconst a = 1;");
    expect(el.querySelector("pre")).toBe(pre);
    expect(pre?.textContent).toBe("const a = 1;");
  } finally { vi.useRealTimers(); }
});

it("keeps the streamed DOM until the host renderer is ready and the selection is released", () => {
  const el = host();
  let ready: (() => void) | undefined;
  const markdown = vi.fn((text: string, target: HTMLElement, _: string, done?: () => void) => {
    target.textContent = "host:" + text;
    ready = done;
    return () => {};
  });
  const ui = actions({ markdown });
  const draw = (live: boolean) => act(() => render(<MarkdownBlock live={live} text="**回答**" source="" actions={ui} />, el));
  draw(true);
  const stream = el.querySelector<HTMLElement>(".miao-stream")!;
  draw(false);
  expect(el.querySelector(".miao-stream")).toBe(stream);
  document.getSelection()!.selectAllChildren(stream);
  act(() => ready?.());
  expect(el.querySelector(".miao-stream")).toBe(stream);
  act(() => { document.getSelection()!.removeAllRanges(); document.dispatchEvent(new Event("selectionchange")); });
  expect(el.querySelector(".miao-stream")).toBeNull();
  expect(el.textContent).toBe("host:**回答**");
});

it("keeps a finished preview when the selection wraps its transcript", () => {
  const pane = host();
  pane.className = "miao-comment-messages";
  const before = document.createElement("p");
  const after = document.createElement("p");
  before.textContent = "前文";
  after.textContent = "后文";
  document.body.insertBefore(before, pane);
  document.body.append(after);
  hosts.push(before, after);
  let ready: (() => void) | undefined;
  const markdown = vi.fn((text: string, target: HTMLElement, _: string, done?: () => void) => {
    target.textContent = "host:" + text;
    ready = done;
    return () => {};
  });
  const draw = (live: boolean) => act(() => render(<MarkdownBlock live={live} text="**回答**" source="" actions={actions({ markdown })} />, pane));
  draw(true);
  draw(false);
  const range = document.createRange();
  range.setStart(before.firstChild!, 0);
  range.setEnd(after.firstChild!, 2);
  document.getSelection()!.removeAllRanges();
  document.getSelection()!.addRange(range);
  act(() => ready?.());
  expect(pane.querySelector(".miao-stream")).toBeTruthy();
  act(() => { document.getSelection()!.removeAllRanges(); document.dispatchEvent(new Event("selectionchange")); });
  expect(pane.querySelector(".miao-stream")).toBeNull();
  expect(pane.textContent).toBe("host:**回答**");
});

it("swaps a finished preview when the selection sits outside its transcript", () => {
  const pane = host();
  pane.className = "miao-comment-messages";
  const outside = document.body.appendChild(document.createElement("p"));
  outside.textContent = "正文选区";
  hosts.push(outside);
  let ready: (() => void) | undefined;
  const markdown = vi.fn((text: string, target: HTMLElement, _: string, done?: () => void) => {
    target.textContent = "host:" + text;
    ready = done;
    return () => {};
  });
  const draw = (live: boolean) => act(() => render(<MarkdownBlock live={live} text="**回答**" source="" actions={actions({ markdown })} />, pane));
  draw(true);
  draw(false);
  const range = document.createRange();
  range.selectNodeContents(outside);
  document.getSelection()!.removeAllRanges();
  document.getSelection()!.addRange(range);
  act(() => ready?.());
  expect(pane.querySelector(".miao-stream")).toBeNull();
  expect(pane.textContent).toBe("host:**回答**");
});

it("keeps one renderer across completion without a host renderer", () => {
  const el = host();
  const ui = actions();
  const reply: Message = { ...message("assistant", "- 一\n- 二") };
  act(() => render(<ReplyBody chatRow streaming message={reply} source="" actions={ui} />, el));
  const stream = el.querySelector(".miao-stream");
  act(() => render(<ReplyBody chatRow message={{ ...reply, status: "done" }} source="" actions={ui} />, el));
  expect(el.querySelector(".miao-stream")).toBe(stream);
});

it("streams inline Markdown and hands off to the host renderer without a blank frame", () => {
  const el = host();
  let ready: (() => void) | undefined;
  const dispose = vi.fn();
  const openLink = vi.fn();
  const markdown = vi.fn((_: string, __: HTMLElement, ___: string, done?: () => void) => { ready = done; return dispose; });
  const handlers = { setExpanded: vi.fn(), ui: actions({ markdown, openLink }), source: "n.md" };
  const text = "| a | b |\n| - | - |\n| [[笔记]] | 2 |";
  act(() => syncInlineProgress(el, { phase: "running", liveText: text, segmentSig: "1", expanded: false }, handlers));
  const body = el.querySelector<HTMLElement>(".miao-inline-live-body")!;
  const table = body.querySelector("table");
  expect(table).toBeTruthy();
  body.querySelector<HTMLElement>(".miao-inline-link")!.click();
  expect(openLink).toHaveBeenCalledWith("笔记", "n.md");
  expect(markdown).not.toHaveBeenCalled();
  act(() => syncInlineProgress(el, { phase: "done", liveText: text, segmentSig: "1", expanded: false }, handlers));
  expect(markdown).toHaveBeenCalledOnce();
  expect(body.querySelector("table")).toBe(table);
  act(() => ready?.());
  expect(body.querySelector(".miao-stream")).toBeNull();
  act(() => destroyInlineProgress(el));
  expect(dispose).toHaveBeenCalledOnce();
});

it("marks long chat transcripts for offscreen skipping while keeping every row", () => {
  const messages = Array.from({ length: 90 }, (_, i) => ({ ...message(i % 2 ? "assistant" : "user", "row " + i), status: "done" as const }));
  const chat = { session: { id: "s", messages }, queue: [], subscribe: () => () => {} };
  const runtime = new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn());
  const el = host();
  act(() => render(<ChatView chat={chat as unknown as ChatProps["chat"]} shape="expanded" setShape={vi.fn()}
    currentNote={() => undefined} openFile={vi.fn()} draft={new Draft()} runtime={runtime} actions={actions()} />, el));
  expect(el.querySelector(".miao-long-transcript")).toBeNull();
  act(() => el.querySelector<HTMLButtonElement>(".miao-earlier")!.click());
  const transcript = el.querySelector(".miao-long-transcript")!;
  expect(transcript.querySelectorAll(".miao-message")).toHaveLength(80);
  expect(transcript.textContent).toContain("row 10");
  expect(transcript.querySelector<HTMLElement>(".miao-message")!.style.getPropertyValue("--miao-row-size")).toMatch(/px$/);
});

it("unfolds long comment threads in place and defers offscreen host rendering", async () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ ...message("assistant", "回复 " + i), status: "done" as const }));
  const thread: CommentThread = { id: "t", messages: items, anchor: documentAnchor() };
  const comments = new Comments({
    get: async () => ({ id: "n", threads: [thread] }), save: vi.fn(), rename: vi.fn(), delete: vi.fn()
  }, { read: async () => "", update: vi.fn(), readTitle: vi.fn(), renameTitle: vi.fn() }, vi.fn(), vi.fn(), vi.fn());
  await comments.open("n.md");
  const observers: (() => void)[] = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) {
      observers.push(() => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver));
    }
    observe() {}
    disconnect() {}
  });
  const markdown = vi.fn((text: string, target: HTMLElement, _: string, done?: () => void) => { target.textContent = text; done?.(); return () => {}; });
  const draft = new Draft();
  const ui = { runtime: new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn()), comments, sendToAgent: false,
    remove: vi.fn(), quoteChat: vi.fn(), reveal: vi.fn(), draftFor: () => draft, actions: actions({ markdown }) };
  const el = host();
  const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(2000);
  try {
    act(() => render(<CommentCard ui={ui} thread={thread} source="" />, el));
    expect(markdown).not.toHaveBeenCalled();
    const pane = el.querySelector<HTMLElement>(".miao-comment-messages")!;
    const last = pane.querySelector<HTMLElement>(`[data-miao-message="${items.at(-1)!.id}"]`)!;
    last.getBoundingClientRect = () => new DOMRect(0, pane.querySelectorAll(".miao-comment-message").length * 50 - pane.scrollTop, 300, 50);
    act(() => pane.querySelector<HTMLButtonElement>(".miao-fold-replies")!.click());
    expect(pane.classList.contains("miao-long-transcript")).toBe(true);
    expect(pane.querySelectorAll(".miao-comment-message")).toHaveLength(20);
    expect(pane.scrollTop).toBe(900);
    expect(pane.textContent).toContain("回复 7");
    act(() => observers.at(-1)!());
    expect(markdown).toHaveBeenCalledOnce();
  } finally { height.mockRestore(); comments.dispose(); }
});

it("defines the code copy placement and table scrolling styles", () => {
  const css = readFileSync("src/styles.css", "utf8");
  expect(css).toMatch(/button\.miao-code-copy,[\s\S]*?top: 6px; right: 6px;[\s\S]*?opacity: 0;/);
  expect(css).toMatch(/\.miao-table \{[^}]*overflow-x: auto/);
});

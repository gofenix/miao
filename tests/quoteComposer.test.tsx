/** @vitest-environment happy-dom */
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { VaultChat } from "../src/core/vaultChatRunner";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";
import { ChatView } from "../src/ui/chat";
import { Composer } from "../src/ui/composer";
import { ReplyBody } from "../src/ui/reply";
import { Draft } from "../src/ui/shared";
import { revealQuoteSource } from "../src/ui/quoteDraft";

const host = document.createElement("div");
afterEach(() => { act(() => render(null, host)); host.remove(); document.body.replaceChildren(); });

function mount(draft = new Draft("先写一句"), inComment = false) {
  const runtime = new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn());
  const submit = vi.fn();
  document.body.append(host);
  act(() => render(<Composer comment={inComment ? { toAgent: true, set: vi.fn() } : undefined} draft={draft} runtime={runtime} submit={submit}
    actions={{ attach: vi.fn(), remove: vi.fn(), report: vi.fn() }} placeholder="输入" />, host));
  return { draft, submit, runtime, input: host.querySelector<HTMLElement>(".miao-composer-input")! };
}

it("inserts an inline quote chip at the last caret and keeps typing after it", () => {
  const { draft, input } = mount();
  act(() => { draft.caret = 1; draft.quote("被引用的回复原文片段"); });
  const chip = host.querySelector<HTMLElement>(".miao-quote-chip")!;
  expect(chip).toBeTruthy();
  expect(chip.textContent).toContain("被引用的回复原文片段".slice(0, 8));
  expect(input.textContent).toContain("先");
  expect(input.textContent).toContain("写一句");
  act(() => {
    input.append(document.createTextNode("继续"));
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  });
  expect(draft.text.endsWith("继续") || draft.messageText().includes("继续")).toBe(true);
});

it("quotes into the comment composer and keeps typing after the chip", async () => {
  const { draft, submit, input } = mount(new Draft(), true);
  let id = "";
  act(() => { id = draft.quote("选中的回复", { messageId: "m1", excerpt: "选中的回复" })!; });
  expect(document.querySelector(".miao-quote-card")).toBeNull();
  expect(document.activeElement).toBe(input);
  act(() => {
    input.append(document.createTextNode("接着写"));
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  });
  expect(draft.chips[0]?.text).toBe("选中的回复");
  expect(draft.text).toContain("接着写");
  expect(submit).not.toHaveBeenCalled();
  await act(async () => { host.querySelector<HTMLButtonElement>(".miao-send")!.click(); });
  expect(submit).toHaveBeenCalledWith("> 选中的回复\n\n接着写", []);
  expect(id).toBeTruthy();
});

it("keeps IME text and offers only quote in global chat", async () => {
  const { draft, input } = mount(new Draft());
  act(() => {
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    input.append(document.createTextNode("zhong"));
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  });
  expect(draft.text).toBe("");
  act(() => {
    input.replaceChildren(document.createTextNode("中文"));
    input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  });
  expect(draft.text).toBe("中文");

  const chat = new VaultChat(
    { list: async () => [], get: async () => undefined, save: async () => {}, delete: async () => [] },
    vi.fn(async () => {}), vi.fn(), vi.fn()
  );
  chat.newChat();
  chat.session!.messages.push({ id: "reply-1", role: "assistant", text: "可选中的回答", at: 1, status: "done" });
  const view = new Draft();
  const runtime = new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn());
  act(() => render(<ChatView chat={chat} shape="docked" setShape={vi.fn()} openFile={vi.fn()}
    currentNote={() => undefined} draft={view} runtime={runtime}
    actions={{ attach: vi.fn(), remove: vi.fn(), report: vi.fn() }} />, host));
  const article = host.querySelector("[data-miao-message='reply-1']")!;
  const range = document.createRange();
  range.selectNodeContents(article);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  act(() => { host.querySelector(".miao-chat-log")!.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 })); });
  expect(document.querySelector('.miao-quote-popup [aria-label="引用"]')).toBeTruthy();
  expect(document.querySelector('.miao-quote-popup [aria-label="评论"]')).toBeNull();
  act(() => document.querySelector<HTMLButtonElement>('.miao-quote-popup [aria-label="引用"]')!.click());
  act(() => host.querySelector<HTMLElement>(".miao-quote-chip")!.click());
  expect(article.classList.contains("miao-quote-flash")).toBe(true);
  expect(document.querySelector(".miao-quote-card")).toBeNull();
});

it("renders sent quotes and opinions in the original order", () => {
  const host = document.createElement("div");
  act(() => render(<ReplyBody message={{ id: "u", role: "user", at: 1, text: "先问\n\n> 原文甲\n\n我的意见\n\n> 原文乙" }}
    actions={{ attach: vi.fn(), remove: vi.fn(), report: vi.fn() }} source="" />, host));
  expect([...host.querySelectorAll(".miao-sent-quote")].map(node => node.textContent)).toEqual(["原文甲", "原文乙"]);
  expect(host.textContent).toContain("先问");
  expect(host.textContent).toContain("我的意见");
  act(() => render(null, host));
});

it("does not jump when the quoted source is gone", () => {
  document.body.append(host);
  const message = document.createElement("article");
  message.dataset.miaoMessage = "alive";
  message.textContent = "还在的原文";
  host.append(message);
  expect(revealQuoteSource(document, { messageId: "missing", excerpt: "还在的原文" }, "还在的原文")).toBe(false);
  expect(revealQuoteSource(document, { messageId: "alive", excerpt: "还在的原文" }, "还在的原文")).toBe(true);
  expect(message.classList.contains("miao-quote-flash")).toBe(true);
});

it("limits history jumps to unique earlier originals in the same conversation", () => {
  document.body.append(host);
  host.innerHTML = `<div class="miao-chat">
    <article data-miao-message="a"><div class="miao-markdown">最初的原文</div></article>
    <article data-miao-message="b"><div class="miao-prose"><blockquote class="miao-sent-quote">最初的原文</blockquote></div></article>
    <article data-miao-message="c"><div class="miao-markdown">最初的原文</div></article>
  </div><article data-miao-message="other"><div class="miao-markdown">最初的原文</div></article>`;
  const quote = host.querySelector("blockquote")!;
  expect(revealQuoteSource(document, undefined, "最初的原文", quote)).toBe(true);
  expect(host.querySelector(".miao-quote-flash")?.getAttribute("data-miao-message")).toBe("a");
  expect(revealQuoteSource(document, undefined, "最初的原文", host.querySelector(".miao-chat"))).toBe(false);
});

it("keeps the insertion point on blur and returns focus to the comment composer", () => {
  const { draft, input } = mount(new Draft("甲乙"), true);
  draft.caret = 1;
  act(() => { input.focus(); document.getSelection()?.removeAllRanges(); input.blur(); });
  act(() => { draft.quote("原话"); });
  expect(draft.messageText()).toBe("甲\n\n> 原话\n\n乙");
  expect(document.activeElement).toBe(input);
  expect(document.querySelector(".miao-quote-card")).toBeNull();
});

it("keeps comment composer focus after send and ignores Escape while IME is composing", async () => {
  const { draft, input, submit } = mount(new Draft("先写"), true);
  act(() => { input.focus(); });
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(submit).toHaveBeenCalledWith("先写", []);
  expect(document.activeElement).toBe(input);
  expect(draft.text).toBe("");
  act(() => {
    input.replaceChildren(document.createTextNode("还在写"));
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  });
  const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  act(() => { input.dispatchEvent(escape); });
  expect(escape.defaultPrevented).toBe(true);
  expect(draft.text).toBe("还在写");
  act(() => {
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, isComposing: true }));
  });
  expect(document.activeElement).toBe(input);
});

it("publishes ordinary chat edits without rendering controls and keeps undo, IME and mentions live", () => {
  host.classList.add("miao-chat");
  vi.stubGlobal("CSS", { supports: () => true });
  try {
    const { draft, input, runtime } = mount(new Draft("甲"));
    const agents = vi.spyOn(runtime, "agents", "get").mockReturnValue(["pi", "claude"]);
    const changes: string[] = [];
    draft.subscribe(() => changes.push(draft.text));
    function type(text: string) {
      input.textContent = text;
      document.getSelection()!.collapse(input.firstChild, text.length);
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    }
    act(() => { input.focus(); type("甲乙"); });
    expect(changes).toEqual(["甲乙"]);
    expect(draft.caret).toBe(2);
    expect(agents).not.toHaveBeenCalled();
    act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true })); });
    expect(input.textContent).toBe("甲");
    act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, shiftKey: true })); });
    expect(input.textContent).toBe("甲乙");
    act(() => {
      input.dispatchEvent(new CompositionEvent("compositionstart"));
      type("甲乙bing");
    });
    expect(draft.text).toBe("甲乙");
    act(() => {
      input.textContent = "甲乙丙";
      input.dispatchEvent(new CompositionEvent("compositionend"));
    });
    expect(draft.text).toBe("甲乙丙");
    act(() => type("甲乙丙 @cl"));
    expect(document.querySelector(".miao-mention")?.textContent).toContain("@Claude");
    act(() => type(" "));
    expect(document.querySelector(".miao-mention")).toBeNull();
    expect(host.querySelector<HTMLButtonElement>(".miao-send")!.disabled).toBe(true);
  } finally {
    host.classList.remove("miao-chat");
    vi.unstubAllGlobals();
  }
});

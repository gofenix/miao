/** @vitest-environment happy-dom */
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";
import { Composer } from "../src/ui/composer";
import { caretOffset, insertPlain, paintEditor, readEditor, refreshCode, setCaret } from "../src/ui/quoteEditor";
import { Draft } from "../src/ui/shared";

const host = document.createElement("div");
afterEach(() => { act(() => render(null, host)); host.remove(); document.body.replaceChildren(); });

const KEYS = 40;
const HUGE_QUOTE = "引用正文".repeat(400);

function mount(draft = new Draft()) {
  const runtime = new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn());
  document.body.append(host);
  act(() => render(<Composer draft={draft} runtime={runtime} submit={vi.fn()}
    actions={{ attach: vi.fn(), remove: vi.fn(), report: vi.fn() }} placeholder="输入" />, host));
  const input = host.querySelector<HTMLElement>(".miao-composer-input")!;
  act(() => { input.focus(); setCaret(input, draft.caret); });
  return { draft, input };
}

function clipboard(text: string) {
  return { files: [], types: ["text/plain"], setData: () => {}, getData: (type: string) => type === "text/plain" ? text : "" };
}

function paste(input: HTMLElement, text: string) {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: clipboard(text) });
  act(() => { input.dispatchEvent(event); });
}

function typeChar(input: HTMLElement, char: string) {
  insertPlain(input, char);
  input.dispatchEvent(new InputEvent("input", { bubbles: true, data: char, inputType: "insertText" }));
}

function countRebuilds(input: HTMLElement, run: () => void) {
  let rebuilds = 0;
  const original = input.replaceChildren.bind(input);
  input.replaceChildren = ((...nodes: Parameters<HTMLElement["replaceChildren"]>) => {
    rebuilds++;
    return original(...nodes);
  }) as HTMLElement["replaceChildren"];
  try { run(); }
  finally { input.replaceChildren = original; }
  return rebuilds;
}

it("keeps painted code and quote DOM while typing ordinary trailing text", () => {
  const plain = mount();
  expect(countRebuilds(plain.input, () => {
    for (let i = 0; i < KEYS; i++) act(() => typeChar(plain.input, "字"));
  })).toBe(0);

  const coded = mount();
  paste(coded.input, "前言\n```js\nconst a = 1\n```\n");
  act(() => typeChar(coded.input, "起"));
  const codeNode = coded.input.querySelector(".miao-input-code");
  expect(countRebuilds(coded.input, () => {
    for (let i = 0; i < KEYS; i++) act(() => typeChar(coded.input, "字"));
  })).toBe(0);
  expect(coded.input.querySelector(".miao-input-code")).toBe(codeNode);
  expect(coded.input.querySelector(".miao-input-code.is-keyword")?.textContent).toBe("const");
  expect(coded.input.textContent?.endsWith("字".repeat(KEYS))).toBe(true);

  const quoted = mount();
  act(() => { quoted.draft.quote("引用甲"); quoted.draft.quote("引用乙"); quoted.draft.quote("引用丙"); });
  const quoteChip = quoted.input.querySelector("[data-miao-quote-id]");
  expect(countRebuilds(quoted.input, () => {
    for (let i = 0; i < KEYS; i++) act(() => typeChar(quoted.input, "字"));
  })).toBe(0);
  expect(quoted.input.querySelector("[data-miao-quote-id]")).toBe(quoteChip);
  expect(quoted.draft.chips).toHaveLength(3);
});

it("repaints when the browser appends plain text inside the trailing highlight span", () => {
  const { draft, input } = mount();
  paste(input, "看 `const a = 1`");
  const tail = [...input.querySelectorAll<HTMLElement>(".miao-input-code")].at(-1)!;
  expect(tail.classList.contains("is-fence")).toBe(true);
  act(() => {
    tail.append(document.createTextNode(" ordinary"));
    setCaret(input, (input.textContent ?? "").length);
    input.dispatchEvent(new InputEvent("input", { bubbles: true, data: " ordinary", inputType: "insertText" }));
  });
  expect(draft.text.endsWith(" ordinary")).toBe(true);
  expect([...input.querySelectorAll(".miao-input-code")].at(-1)?.textContent).toBe("`");
  expect([...input.querySelectorAll(".miao-input-code")].some(node => node.textContent?.includes("ordinary"))).toBe(false);
  expect(input.textContent).toContain("` ordinary");
});

it("keeps a large quote chip and code marks while typing after both", () => {
  const { draft, input } = mount();
  paste(input, HUGE_QUOTE);
  expect(draft.chips[0]?.pasted).toBe(true);
  expect(draft.chips[0]?.text).toBe(HUGE_QUOTE);
  paste(input, "\n```js\nconst a = 1\n```\n");
  const chip = input.querySelector("[data-miao-quote-id]");
  const codeNode = input.querySelector(".miao-input-code");
  expect(chip).toBeTruthy();
  expect(codeNode).toBeTruthy();
  act(() => typeChar(input, "起"));
  expect(countRebuilds(input, () => {
    for (let i = 0; i < KEYS; i++) act(() => typeChar(input, "字"));
  })).toBe(0);
  expect(input.querySelector("[data-miao-quote-id]")).toBe(chip);
  expect(input.querySelector(".miao-input-code")).toBe(codeNode);
  expect(input.querySelector(".miao-input-code.is-keyword")?.textContent).toBe("const");
  expect(draft.chips[0]?.text).toBe(HUGE_QUOTE);
});

it("does not trust a stale highlight after paintEditor redraws the box", () => {
  const el = document.body.appendChild(document.createElement("div"));
  const parts = [{ type: "text" as const, value: "`const`\n后" }];
  paintEditor(el, parts, new Map());
  const mark = el.querySelector(".miao-input-code");
  refreshCode(el, parts, []);
  expect(el.querySelector(".miao-input-code")).toBe(mark);
  const tail = [...el.querySelectorAll<HTMLElement>(".miao-input-code")].at(-1)!;
  tail.append(document.createTextNode("x"));
  const dirty = readEditor(el);
  paintEditor(el, dirty.parts, new Map());
  const painted = el.querySelector(".miao-input-code");
  refreshCode(el, dirty.parts, dirty.chips);
  expect(el.querySelector(".miao-input-code")).toBe(painted);
  expect([...el.querySelectorAll(".miao-input-code")].some(node => node.textContent?.includes("x"))).toBe(false);
  el.remove();
});

it("keeps highlight correct when the browser types at the end of the last text node", () => {
  const { draft, input } = mount();
  paste(input, "看 `const a = 1`");
  act(() => typeChar(input, " "));
  const mark = input.querySelector(".miao-input-code");
  expect(countRebuilds(input, () => {
    for (const char of ["普", "通"]) {
      act(() => {
        const tail = input.lastChild;
        if (tail?.nodeType === Node.TEXT_NODE) tail.textContent = (tail.textContent ?? "") + char;
        else input.append(document.createTextNode(char));
        setCaret(input, (input.textContent ?? "").replace(/\u00a0/g, " ").length);
        input.dispatchEvent(new InputEvent("input", { bubbles: true, data: char, inputType: "insertText" }));
      });
    }
  })).toBe(0);
  expect(draft.text.endsWith(" 普通")).toBe(true);
  expect(input.querySelector(".miao-input-code")).toBe(mark);
  expect([...input.querySelectorAll(".miao-input-code")].at(-1)?.textContent).toBe("`");
  expect([...input.querySelectorAll(".miao-input-code")].some(node => node.textContent?.includes("普通"))).toBe(false);
});

it("keeps the native caret when code marks and quotes stay the same", () => {
  const { input } = mount();
  paste(input, "看 `const a = 1` ");
  act(() => typeChar(input, "后"));
  const mark = input.querySelector(".miao-input-code");
  expect(countRebuilds(input, () => act(() => typeChar(input, "续")))).toBe(0);
  expect(input.querySelector(".miao-input-code")).toBe(mark);
  expect(caretOffset(input)).toBe((input.textContent ?? "").replace(/\u00a0/g, " ").length);
  expect(input.textContent).toContain("后续");
});

it("repaints highlighting when a code token changes", () => {
  const { draft, input } = mount();
  act(() => {
    input.replaceChildren(document.createTextNode("`con`"));
    setCaret(input, 4);
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  });
  expect(draft.text).toBe("`con`");
  expect(input.querySelector(".miao-input-code.is-keyword")).toBeNull();
  act(() => {
    const code = [...input.querySelectorAll(".miao-input-code")].find(node => node.textContent === "con") ?? input;
    const text = code.firstChild ?? code;
    if (text.nodeType === Node.TEXT_NODE) text.textContent = "const";
    else input.replaceChildren(document.createTextNode("`const`"));
    setCaret(input, 6);
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  });
  expect(draft.text).toBe("`const`");
  expect(input.querySelector(".miao-input-code.is-keyword")?.textContent).toBe("const");
});

it("highlights ordinary code typed on a new line inside an unclosed fence", () => {
  const { draft, input } = mount();
  paste(input, "```js\n");
  expect(input.querySelector(".miao-input-code.is-fence")).toBeTruthy();
  act(() => {
    typeChar(input, "\n");
    typeChar(input, "c");
    typeChar(input, "o");
    typeChar(input, "n");
    typeChar(input, "s");
    typeChar(input, "t");
  });
  expect(draft.text).toContain("const");
  expect(input.querySelector(".miao-input-code.is-keyword")?.textContent).toBe("const");
  expect([...input.querySelectorAll(".miao-input-code")].some(node => node.textContent === "const")).toBe(true);
});

it("drops stale code marks after the editor text crosses the tokenize limit", () => {
  const el = document.body.appendChild(document.createElement("div"));
  const short = [{ type: "text" as const, value: "`const`" }];
  paintEditor(el, short, new Map());
  expect(el.querySelector(".miao-input-code.is-keyword")?.textContent).toBe("const");
  const long = [{ type: "text" as const, value: "`const`" + "字".repeat(20000) }];
  el.append(document.createTextNode("字".repeat(20000)));
  refreshCode(el, long, []);
  expect(el.querySelector(".miao-input-code")).toBeNull();
  expect(el.textContent).toBe(long[0]!.value);
  el.remove();
});

it("does not rebuild the editor while IME is composing around code", () => {
  const { draft, input } = mount();
  paste(input, "`code`");
  const before = draft.text;
  expect(countRebuilds(input, () => {
    act(() => {
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      typeChar(input, "拼");
    });
  })).toBe(0);
  expect(draft.text).toBe(before);
  act(() => { input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); });
  expect(draft.text).toContain("拼");
});

it("keeps a caret line after Shift+Enter without adding a newline to sent or restored text", () => {
  const { draft, input } = mount(new Draft("a"));
  const newline = () => act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
  });
  newline();
  newline();
  expect(input.querySelectorAll("br")).toHaveLength(3);
  expect(draft.messageText()).toBe("a\n\n");
  expect(caretOffset(input)).toBe(3);
  const saved = draft.snapshot();
  act(() => draft.clear());
  act(() => draft.restore(saved));
  expect(input.querySelectorAll("br")).toHaveLength(3);
  expect(caretOffset(input)).toBe(3);
  act(() => typeChar(input, "b"));
  expect(draft.messageText()).toBe("a\n\nb");
  setCaret(input, 1);
  newline();
  act(() => typeChar(input, "x"));
  expect(draft.messageText()).toBe("a\nx\n\nb");
});

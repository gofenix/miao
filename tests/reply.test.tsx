/** @vitest-environment happy-dom */
import { act } from "preact/test-utils";
import { render } from "preact";
import { isValidElement, toChildArray, type ComponentChildren, type VNode } from "preact";
import { describe, expect, it, vi } from "vitest";
import { agentStatus, waitingForResponse, type Message } from "../src/core/types";
import { followBottom, trackScroll, Elapsed, ReplyBody, WorkProcess, processLength } from "../src/ui/reply";

import { elapsedText, toolSummary } from "../src/ui/toolSummary";

function elements(tree: ComponentChildren): VNode<{ class?: string; count?: number; segments?: Message["segments"] }>[] {
  return toChildArray(tree).flatMap(child => isValidElement(child) ? [child, ...elements(child.props.children)] : []);
}

function textContent(tree: ComponentChildren): string {
  return toChildArray(tree).map(child => isValidElement(child) ? textContent(child.props.children) : String(child)).join("");
}

function trace(overrides: Partial<Message>) {
  const message: Message = {
    id: "reply", role: "assistant", text: "回答", at: 1000,
    segments: [{ type: "thinking", text: "思考" }, { type: "text", text: "回答" }], ...overrides
  };
  const nodes = elements(ReplyBody({ message, streaming: true, source: "笔记.md", actions: {
    attach: vi.fn(), remove: vi.fn(), preview: vi.fn(), report: vi.fn()
  } }));
  const status = nodes.find(node => node.props.class === "miao-run-status" || node.type === WorkProcess);
  return { nodes, text: textContent(status?.props.children).trim(),
    elapsed: elements(status?.props.children).find(node => node.type === Elapsed) };
}

describe("inline activity", () => {
  it("shows silent chat and comment turns without replacing the clock or terminal status", () => {
    for (const segments of [[], [{ type: "thinking" as const, text: "work" }]]) {
      const waiting = trace({ [waitingForResponse]: true, retrying: true, segments });
      expect(waiting.text).toBe("还在想…");
      expect(waiting.elapsed).toBeUndefined();
      expect(trace({ retrying: true, segments }).text).toBe("重新连一下…");
      expect(trace({ [waitingForResponse]: true, status: "error", segments }).text).toBe("没能完成");
    }
  });
  it("presents provider status transiently without inventing an activity", () => {
    const metadata = { [agentStatus]: "compacting" };
    expect(trace(metadata).text).toBe("compacting");
    expect(JSON.stringify(metadata)).toBe("{}");
    expect(trace({ segments: [], text: "" }).text).toBe("在想…");
    expect(trace({}).text).toBe("");
    expect(trace({ segments: [{ type: "tools", steps: [{ id: "1", name: "Read", input: "private" }] }] }).text).toBe("阅读");
  });
  it("shows one live timer and formats elapsed work time once", () => {
    expect(trace({}).elapsed).toBeUndefined();
    expect(trace({ status: "done", durationMs: 556000 }).text).toBe("思考与步骤");
    expect(elapsedText(3300)).toBe("3 秒");
    expect(elapsedText(65_000)).toBe("1 分 5 秒");
    expect(trace({ status: "stopped" }).text).toBe("已停下");
    expect(trace({ status: "error" }).text).toBe("没能完成");
  });
  it("keeps groups between the original text segments without eagerly rendering tools", () => {
    const segments: NonNullable<Message["segments"]> = [
      { type: "text", text: "先核对" },
      { type: "tools", steps: [{ id: "1", name: "Read", input: "a.md" }] },
      { type: "text", text: "再搜索" },
      { type: "tools", steps: [{ id: "2", name: "grep", input: "b" }] },
      { type: "thinking", text: "过程" },
      { type: "text", text: "回答" }
    ];
    const { nodes } = trace({ segments, status: "done" });
    const work = nodes.find(n => n.type === WorkProcess);
    expect(work?.props.segments).toBe(segments);
    expect(work?.props.count).toBe(5);
    expect(nodes.filter(n => n.props.class === "miao-reply-segment")
      .map(n => (n.props.children as VNode<{ text: string }>).props.text)).toEqual(["回答"]);
    expect(nodes.some(n => n.props.class === "miao-tool-step")).toBe(false);
  });
  it("keeps text-only history static and exposes activity without a duration", () => {
    const text = { type: "text" as const, text: "回答" };
    const old = trace({ status: "done", durationMs: 47560, segments: [text] });
    expect(old.text).toBe("");
    expect(old.nodes.some(n => n.type === WorkProcess)).toBe(false);
    expect(trace({ status: "done" }).text).toBe("思考与步骤");
    expect(processLength([{ type: "thinking", text: "过程" }, text, text])).toBe(1);
    expect(processLength([text, { type: "tools", steps: [] }])).toBe(0);
    expect(processLength([])).toBe(0);
  });
  it("counts calls across engines without inferring actions from shell arguments", () => {
    const steps = ["Bash", "bash", "commandExecution", "read", "Read", "Grep", "mcp__magpie__search", "other"]
      .map((name, i) => ({ id: String(i), name, input: "cat file", output: "" }));
    expect(toolSummary(steps, true).label).toBe("命令 × 3 · 阅读 × 2 · 搜索 × 2 · other");
    expect(toolSummary([{...steps[0]!, server: "docs"}], true).label).toBe("命令");
  });
  it("distinguishes failures and unfinished calls from completed calls", () => {
    const steps = [{ id: "1", name: "Read", input: "a" }, { id: "2", name: "Bash", input: "", failed: true }];
    expect(toolSummary(steps, false)).toMatchObject({ label: "阅读 · 命令 · 1 项失败 · 1 项进行中", running: true });
    expect(toolSummary(steps, true).label).toBe("阅读 · 命令 · 1 项失败 · 1 项未完成");
  });
});

it("keeps following late Markdown layout but respects manual upward scroll", () => {
  const el = { scrollHeight: 442, clientHeight: 390, scrollTop: 0 };
  const box = el as HTMLElement, follow = { current: true };
  followBottom(box, follow);
  expect(el.scrollTop).toBe(52);
  el.scrollHeight = 573;
  trackScroll(box, follow, 64);
  followBottom(box, follow);
  expect(el.scrollTop).toBe(183);
  el.scrollTop = 30;
  trackScroll(box, follow, 64);
  el.scrollHeight += 100;
  followBottom(box, follow);
  expect(el.scrollTop).toBe(30);
});

describe("streaming replies", () => {
  function mount() {
    const host = document.createElement("div");
    const markdown = vi.fn(() => () => {});
    const actions = { attach: vi.fn(), remove: vi.fn(), preview: vi.fn(), report: vi.fn(), markdown };
    function draw(text: string, status?: Message["status"], streaming = true) {
      const message: Message = { id: "answer", role: "assistant", at: 1, text, status,
        segments: [{ type: "thinking", text: "过程" }, { type: "text", text }] };
      act(() => render(<ReplyBody message={message} source="笔记.md" actions={actions} streaming={streaming} />, host));
    }
    return { host, draw, markdown };
  }

  it("avoids re-rendering Markdown during a long response and formats the final answer once", () => {
    const { host, draw, markdown } = mount();
    let text = "";
    for (let i = 0; i < 500; i++) {
      text += "**一段比较长的回复**\n";
      draw(text);
    }
    expect(host.querySelector(".miao-prose")?.textContent).toBe(text);
    expect(host.querySelector(".miao-work-content")).toBeNull();
    expect(markdown).not.toHaveBeenCalled();
    draw(text, "done");
    expect(host.querySelector(".miao-work-content")).toBeNull();
    expect(markdown).toHaveBeenCalledTimes(1);
    act(() => render(null, host));
  });

  it.each(["error", "stopped"] as const)("preserves manual disclosure and formats on %s", status => {
    const { host, draw, markdown } = mount();
    draw("abc");
    act(() => host.querySelector<HTMLButtonElement>(".miao-work-toggle")!.click());
    draw("abcd", status);
    expect(host.querySelector(".miao-work-content")?.textContent).toContain("过程");
    expect(markdown).toHaveBeenCalledTimes(1);
    act(() => render(null, host));
  });

  it("renders statusless historical replies without a live timer", () => {
    const { host, draw, markdown } = mount();
    draw("旧回答", undefined, false);
    expect(markdown).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".miao-elapsed")).toBeNull();
    act(() => render(null, host));
  });
});

it("retains streaming prose across tools and only quotes the final answer after rendering", () => {
  const host = document.createElement("div");
  let ready: (() => void) | undefined;
  const markdown = vi.fn((text: string, el: HTMLElement, _: string, done?: () => void) => {
    ready = done;
    el.textContent = text;
    return () => {};
  });
  const actions = { markdown, attach: vi.fn(), remove: vi.fn(), report: vi.fn() };
  const quote = vi.fn();
  const message: Message = { id: "reply", role: "assistant", at: 1, text: "先核对最终回答",
    segments: [{ type: "text", text: "先核对" }, { type: "tools", steps: [{ name: "Read", id: "1", input: "a" }] },
      { type: "text", text: "最终回答" }] };
  const draw = () => act(() => render(<ReplyBody chatRow header message={message} actions={actions} source=""
    streaming={!message.status} chatActions={message.status ? { quote, retry: vi.fn() } : undefined} />, host));
  draw();
  expect(host.textContent).toContain("先核对");
  expect(markdown).not.toHaveBeenCalled();
  message.status = "done";
  draw();
  expect(host.textContent).not.toContain("先核对");
  expect(host.querySelector(".miao-reply-segment > .miao-markdown:not([hidden])")?.textContent).toBe("最终回答");
  act(() => ready?.());
  expect(host.querySelectorAll(".miao-reply-segment > .miao-markdown")).toHaveLength(1);
  host.querySelector<HTMLButtonElement>('[aria-label="引用回答"]')!.click();
  expect(quote).toHaveBeenCalledWith("最终回答");
  act(() => render(null, host));
});

it("keeps the last spoken answer visible when a reply ends on a tool call", () => {
  const host = document.createElement("div");
  const quote = vi.fn();
  const message: Message = { id: "reply", role: "assistant", at: 1, status: "done", text: "批注写好了",
    segments: [{ type: "text", text: "批注写好了" }, { type: "tools", steps: [{ id: "1", name: "miao_comment", input: "批注", output: "ok" }] }] };
  act(() => render(<ReplyBody chatRow header message={message} source="" streaming={false}
    actions={{ attach: vi.fn(), remove: vi.fn(), report: vi.fn() }}
    chatActions={{ quote, retry: vi.fn() }} />, host));
  expect(host.textContent).toContain("批注写好了");
  expect(host.querySelector('[aria-label="引用回答"]')).toBeTruthy();
  expect(host.querySelector('[aria-label="复制原文"]')).toBeTruthy();
  act(() => render(null, host));
});

it("skips invalid message timestamps instead of rendering NaN clocks", () => {
  const host = document.createElement("div");
  const message: Message = { id: "reply", role: "assistant", at: Number.NaN, status: "done", text: "回答" };
  act(() => render(<ReplyBody chatRow header message={message} source="" streaming={false}
    actions={{ attach: vi.fn(), remove: vi.fn(), report: vi.fn() }} />, host));
  expect(host.querySelector("time")).toBeNull();
  expect(host.textContent).not.toContain("NaN");
  act(() => render(null, host));
});

it("renders completed fences as markdown and only downgrades an unclosed tail", () => {
  const host = document.createElement("div");
  const text = "先看这段\n\n```js\nconst a = 1;\n```\n\n再写\n```js\npartial";
  const message: Message = { id: "reply", role: "assistant", at: 1, text,
    segments: [{ type: "text", text }] };
  act(() => render(<ReplyBody chatRow message={message} source="" streaming
    actions={{ attach: vi.fn(), remove: vi.fn(), report: vi.fn() }} />, host));
  expect(host.querySelector(".miao-markdown")?.textContent).toContain("先看这段");
  expect([...host.querySelectorAll("pre")].at(-1)?.textContent).toContain("partial");
  act(() => render(null, host));
});

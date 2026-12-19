import { isValidElement, toChildArray, type ComponentChildren, type VNode } from "preact";
import { describe, expect, it, vi } from "vitest";
import type { Message } from "../src/core/types";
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
  const nodes = elements(ReplyBody({ message, source: "笔记.md", actions: {
    attach: vi.fn(), remove: vi.fn(), preview: vi.fn(), report: vi.fn()
  } }));
  const status = nodes.find(node => node.props.class === "miao-run-status" || node.type === WorkProcess);
  return { nodes, text: textContent(status?.props.children).trim(),
    elapsed: elements(status?.props.children).find(node => node.type === Elapsed) };
}

describe("inline activity", () => {
  it("shows one live timer and formats elapsed work time once", () => {
    expect(trace({}).elapsed?.props).toMatchObject({ at: 1000 });
    expect(trace({ status: "done", durationMs: 556000 }).text).toBe("用时 9 分 16 秒");
    expect(elapsedText(3300)).toBe("3 秒");
    expect(trace({ status: "stopped" }).text).toBe("已停止");
    expect(trace({ status: "error" }).text).toBe("运行失败");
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
    expect(old.text).toBe("用时 47 秒");
    expect(old.nodes.some(n => n.type === WorkProcess)).toBe(false);
    expect(trace({ status: "done" }).text).toBe("工作过程");
    expect(processLength([{ type: "thinking", text: "过程" }, text, text])).toBe(1);
    expect(processLength([text, { type: "tools", steps: [] }])).toBe(2);
    expect(processLength([])).toBe(0);
  });
  it("counts calls across engines without inferring actions from shell arguments", () => {
    const steps = ["Bash", "bash", "commandExecution", "read", "Read", "Grep", "mcp__magpie__search", "other"]
      .map((name, i) => ({ id: String(i), name, input: "cat file", output: "" }));
    expect(toolSummary(steps, true).label).toBe("3 条命令 · 读取文件 2 次 · 搜索 1 次 · magpie 集成 1 次 · other 1 次");
    expect(toolSummary([{...steps[0]!, server: "docs"}], true).label).toBe("已调用 docs 集成 1 次");
  });
  it("distinguishes failures and unfinished calls from completed calls", () => {
    const steps = [{ id: "1", name: "Read", input: "a" }, { id: "2", name: "Bash", input: "", failed: true }];
    expect(toolSummary(steps, false)).toMatchObject({ label: "1 项失败 · 1 项进行中", running: true });
    expect(toolSummary(steps, true).label).toBe("1 项失败 · 1 项未完成");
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

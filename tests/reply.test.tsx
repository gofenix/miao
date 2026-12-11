import { isValidElement, toChildArray, type ComponentChildren, type VNode } from "preact";
import { describe, expect, it, vi } from "vitest";
import type { Message } from "../src/core/types";
import { Elapsed, ReplyBody } from "../src/ui/reply";

function elements(tree: ComponentChildren): VNode[] {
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
  }, compactTrace: true }));
  const details = nodes.filter(node => node.type === "details");
  expect(details).toHaveLength(1);
  expect(details[0]?.props).toMatchObject({ class: "miao-trace-summary" });
  const summary = nodes.find(node => node.type === "summary");
  const text = textContent(summary?.props.children).trim();
  return { text, elapsed: elements(summary?.props.children).find(node => node.type === Elapsed) };
}

describe("compact process trace", () => {
  it("shows elapsed time without a zero-step count while thinking", () => {
    const { text, elapsed } = trace({});
    expect(text).toBe("正在思考…");
    expect(elapsed?.props).toMatchObject({ at: 1000 });
  });

  it("omits the step count from finished thinking-only replies", () => {
    expect(trace({ status: "done", durationMs: 3200 }).text).toBe("已思考 3s");
    expect(trace({ status: "done" }).text).toBe("思考过程");
  });

  it("adds up tool groups in a single summary without duplicating trace rows", () => {
    const message: Partial<Message> = { segments: [
      { type: "thinking", text: "先看看笔记" },
      { type: "tools", steps: [{ id: "1", name: "read", input: "笔记.md" }] },
      { type: "thinking", text: "再搜索一下" },
      { type: "tools", steps: [{ id: "2", name: "grep", input: "关键词" }] }
    ] };
    expect(trace(message).text).toBe("正在思考… · 2 步");
    expect(trace({ ...message, status: "done", durationMs: 38000 }).text).toBe("已思考 38s · 执行 2 步");
  });
});

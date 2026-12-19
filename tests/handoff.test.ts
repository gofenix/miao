import { describe, expect, it, vi } from "vitest";
import { promptWithHandoff, summarizeHandoff } from "../src/core/handoff";
import type { TurnExecutor } from "../src/runtime/runTurn";

const source = { agent: "pi", sessionId: "native-pi" } as const;

describe("native semantic handoff", () => {
  it("asks only the source session once, forwards text only and preserves the new request", async () => {
    const run = vi.fn<TurnExecutor>(async (request, observer) => {
      expect(request).toMatchObject({ runtime: { agent: "pi" }, sessionId: "native-pi", images: [], summaryOnly: true });
      expect(request.prompt).toContain("不要调用工具");
      expect(request.history).toBeUndefined();
      observer.session("ignored");
      observer.event({ type: "thinking", delta: "private" });
      observer.event({ type: "text", delta: "选择" });
      observer.event({ type: "text", delta: "方案 B" });
    });
    const handoff = await summarizeHandoff(run, source, new AbortController().signal);
    expect(run).toHaveBeenCalledTimes(1);
    expect(handoff).toBe("选择方案 B");
    const prompt = "  继续\n";
    expect(promptWithHandoff({ prompt })).toBe(prompt);
    const combined = promptWithHandoff({ prompt, handoff });
    expect(combined).toContain("选择方案 B");
    expect(combined).toContain("miao_conversation_history");
    expect(combined.endsWith(prompt)).toBe(true);
  });

  it("caps streamed output and ignores an empty response", async () => {
    const signal = new AbortController().signal;
    const result = await summarizeHandoff(async (_, observer) => {
      observer.event({ type: "text", delta: "a".repeat(1100) });
      observer.event({ type: "text", delta: "b".repeat(200) });
    }, source, signal);
    expect(result).toBe("a".repeat(1100) + "b".repeat(100));
    expect(await summarizeHandoff(async () => {}, source, signal)).toBeUndefined();
  });

  it("aborts on unexpected tools and never accepts a partial summary", async () => {
    await expect(summarizeHandoff(async (request, observer) => {
      observer.event({ type: "text", delta: "partial" });
      observer.event({ type: "tool-start", id: "t", name: "write", summary: "" });
      expect(request.signal.aborted).toBe(true);
    }, source, new AbortController().signal)).rejects.toThrow("工具");
  });

  it("never retries a failed summary or starts one after cancellation", async () => {
    const run = vi.fn(async () => { throw new Error("session missing"); });
    const controller = new AbortController();
    await expect(summarizeHandoff(run, source, controller.signal)).rejects.toThrow("session missing");
    controller.abort();
    await expect(summarizeHandoff(run, source, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("cancels a slow summary without aborting the target turn", async () => {
    vi.useFakeTimers();
    try {
      const signal = new AbortController().signal;
      const run: TurnExecutor = ({ signal }) => new Promise(resolve => signal.addEventListener("abort", () => resolve()));
      const result = expect(summarizeHandoff(run, source, signal)).rejects.toThrow("超时");
      await vi.advanceTimersByTimeAsync(20000);
      await result;
      expect(signal.aborted).toBe(false);
    } finally { vi.useRealTimers(); }
  });
});

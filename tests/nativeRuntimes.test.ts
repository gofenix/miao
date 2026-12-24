import { promptWithHandoff } from "../src/core/handoff";
import { describe, expect, it, vi } from "vitest";
import { ClaudeAdapter, claudeStream } from "../src/runtime/claudeAdapter";
import { CodexAdapter, codexStream } from "../src/runtime/codexAdapter";
import { RuntimeSelection, mentionedAgent, type AgentKind, type RuntimeDefaults } from "../src/runtime/runtimeSelection";
import { VaultChat } from "../src/core/vaultChatRunner";
import type { RuntimeEvent } from "../src/runtime/types";
import { runTurn, type TurnRequest } from "../src/runtime/runTurn";

function recorder() {
  const events: RuntimeEvent[] = [];
  return { events, session: vi.fn(), event: (event: RuntimeEvent) => events.push(event) };
}

describe("native engine routing", () => {
  it("coalesces provider labels without adding them to prose or history", async () => {
    vi.useFakeTimers();
    try {
      const update = vi.fn();
      const result = await runTurn(async (_, observer) => {
        const claude = claudeStream(observer);
        claude({ type: "system", subtype: "status", status: "compacting" });
        vi.advanceTimersByTime(50);
        expect(update).toHaveBeenLastCalledWith([], "", undefined, "compacting");
        claude({ type: "tool_progress", tool_name: "Read" });
        vi.advanceTimersByTime(50);
        expect(update).toHaveBeenLastCalledWith([], "", undefined, "Read");
        const codex = codexStream(observer);
        for (let i = 0; i < 50; i++) codex("item/mcpToolCall/progress", { message: "step " + i });
        vi.advanceTimersByTime(50);
        expect(update).toHaveBeenCalledTimes(3);
        expect(update).toHaveBeenLastCalledWith([], "", undefined, "step 49");
        observer.event({ type: "text", delta: "result" });
      }, { prompt: "question", images: [], signal: new AbortController().signal }, update);
      const segments = [{ type: "text", text: "result" }];
      expect(update).toHaveBeenLastCalledWith(segments, "result", undefined, undefined);
      expect(result.segments).toEqual(segments);
      expect(result.text).toBe("result");
    } finally { vi.useRealTimers(); }
  });

  it("recognizes agent names and aliases without hijacking addresses", () => {
    const agents: AgentKind[] = ["pi", "claude", "codex", "agy"];
    expect(mentionedAgent("@Agy 修改", agents)).toBe("agy");
    expect(mentionedAgent("请 @Antigravity 处理", agents)).toBe("agy");
    expect(mentionedAgent("@Antigravity 处理", ["pi"])).toBeUndefined();
    expect(mentionedAgent("user@agy.test", agents)).toBeUndefined();
    expect(mentionedAgent("@CC 改写", agents)).toBe("claude");
    expect(mentionedAgent("请 @Claude 修改", agents)).toBe("claude");
    expect(mentionedAgent("@Codex", agents)).toBe("codex");
    for (const literal of ["`@Claude`", "「@Pi」", "“@Codex”", "'@Claude'", "\\@Pi", "```ts\n@Pi\n```", "~~~md\n@Claude\n~~~", "> @Pi"]) {
      expect(mentionedAgent(literal, agents)).toBeUndefined();
      expect(mentionedAgent(literal + "\n@Codex 接着写", agents)).toBe("codex");
    }
    expect(mentionedAgent("a@codex.org", agents)).toBeUndefined();
    expect(mentionedAgent("问一下@Claude", agents)).toBe("claude");
    expect(mentionedAgent("@cc", ["pi"])).toBeUndefined();
  });
  it("restores model and effort per engine across switches and reloads", async () => {
    const defaults: RuntimeDefaults = {};
    const loader = async () => ({ models: [], defaultEfforts: ["medium", "max"] });
    const loaders = { claude: loader, codex: loader };
    const start = { agent: "claude" as const, model: "a", thinking: "max" };
    const runtime = new RuntimeSelection(loaders, start, vi.fn(), defaults);
    runtime.select({ agent: "codex", model: "b", thinking: "medium" });
    await runtime.load();
    const reloaded = new RuntimeSelection(loaders, runtime.value, vi.fn(), structuredClone(defaults));
    reloaded.select({ agent: "claude" });
    expect(reloaded.value).toEqual(start);
    reloaded.select({ agent: "codex" });
    expect(reloaded.value).toEqual(runtime.value);
  });
  it("resumes only the matching native session without injecting intervening transcripts", async () => {
    const calls: TurnRequest[] = [];
    const chat = new VaultChat({ list: async () => [], get: async () => undefined, save: async () => {}, delete: async () => [] },
      async (req, observer) => {
        calls.push(req);
        observer.session(req.runtime!.agent + "-session");
        observer.event({ type: "text", delta: req.runtime!.agent + "-reply" });
      }, vi.fn(), vi.fn());
    for (const agent of ["claude", "codex", "claude"] as const) {
      chat.send(agent + "-question", [], undefined, { agent, model: "", thinking: "" });
    }
    await vi.waitFor(() => expect(chat.active).toBeUndefined());
    expect(calls.map(call => call.sessionId)).toEqual([undefined, undefined, "claude-session"]);
    expect(calls.map(call => call.prompt)).toEqual(["claude-question", "codex-question", "claude-question"]);
    expect(calls.every(call => !call.instructions)).toBe(true);
  });
});

describe("CLI event mapping", () => {
  it("does not duplicate Claude partials and emits verifiable writes only for explicit tools", () => {
    const observer = recorder(), accept = claudeStream(observer);
    accept({ type: "system", subtype: "init", session_id: "abc" });
    accept({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "好" } } });
    accept({ type: "assistant", message: { content: [{ type: "text", text: "好" }, { type: "tool_use", name: "Edit", id: "e",
      input: { file_path: "n.md", old_string: "a", new_string: "b" } }] } });
    accept({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "e" }] } });
    expect(accept({ type: "result", subtype: "success", result: "好" })).toBe(true);
    expect(observer.session).toHaveBeenCalledWith("abc");
    expect(observer.events).toMatchObject([{ type: "text", delta: "好" }, { type: "tool-start", target: "n.md",
      mutation: { edits: [{ oldText: "a", newText: "b" }] } }, { type: "tool-end", failed: false }]);
    expect(() => accept({ type: "result", is_error: true, result: "failed" })).toThrow("failed");
  });
  it("keeps streamed Claude thinking separate from prose without replaying either", () => {
    const observer = recorder(), accept = claudeStream(observer);
    for (const thinking of ["核", "对"]) accept({ type: "stream_event", event: {
      index: 0, type: "content_block_delta", delta: { type: "thinking_delta", thinking }
    } });
    accept({ type: "stream_event", event: { index: 1, type: "content_block_delta", delta: { type: "text_delta", text: "回答" } } });
    accept({ type: "assistant", message: { content: [{ type: "thinking", thinking: "核对" }, { type: "text", text: "回答" }] } });
    expect(observer.events).toEqual([{ type: "thinking", delta: "核" }, { type: "thinking", delta: "对" }, { type: "text", delta: "回答" }]);
  });
  it("accepts Claude thinking blocks, skips redacted data and keeps the result fallback", () => {
    const observer = recorder(), accept = claudeStream(observer);
    accept({ type: "assistant", message: { content: [
      { type: "redacted_thinking", data: "hidden" }, { type: "thinking", thinking: "核对", signature: "sig" }
    ] } });
    accept({ type: "result", subtype: "success", result: "回答" });
    expect(observer.events).toEqual([{ type: "thinking", delta: "核对" }, { type: "text", delta: "回答" }]);
  });
  it("uses Codex deltas or final text once and ignores failed patches", () => {
    const observer = recorder(), accept = codexStream(observer);
    accept("item/agentMessage/delta", { itemId: "a", delta: "hello" });
    accept("item/completed", { item: { type: "agentMessage", id: "a", text: "hello" } });
    accept("item/completed", { item: { type: "agentMessage", id: "b", text: "!" } });
    const item = { type: "fileChange", id: "p", changes: [{ path: "a.md", kind: { type: "add" }, diff: "new" }] };
    accept("item/completed", { item: { ...item, status: "failed" } });
    accept("item/completed", { item: { ...item, status: "completed" } });
    expect(observer.events.filter(e => e.type === "file-change")).toEqual([{ type: "file-change", target: "a.md", mutation: { content: "new" } }]);
    expect(observer.events.flatMap(e => e.type === "text" ? [e.delta] : [])).toEqual(["hello", "!"]);
    expect(accept("turn/completed", { turn: { status: "completed" } })).toBe(true);
    expect(() => accept("turn/completed", { turn: { status: "failed" } })).toThrow();
  });
});

describe("native full access", () => {
  it.each([undefined, "previous"])("enforces restricted permissions on start and resume (%s)", async sessionId => {
    const request = { binary: "unused", cwd: process.cwd(), prompt: "test", sessionId, fullAccess: false };
    const claude = new ClaudeAdapter();
    const exchange = vi.spyOn(claude, "exchange").mockResolvedValue(undefined);
    await claude.run(request, recorder());
    const args = exchange.mock.calls[0]![1];
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("dontAsk");
    expect(args).not.toContain("bypassPermissions");
    if (sessionId) expect(args[args.indexOf("--resume") + 1]).toBe(sessionId);

    const codex = new CodexAdapter(), send = vi.fn();
    vi.spyOn(codex, "exchange").mockImplementation(async (_, __, ___, handle) => {
      const channel = { send, done: vi.fn(), started: vi.fn() };
      handle({ id: 1 }, channel);
      handle({ id: 2, result: { thread: { id: "t" } } }, channel);
      handle({ id: 1, method: "item/fileChange/requestApproval" }, channel);
      handle({ id: 2, method: "item/permissions/requestApproval" }, channel);
      handle({ id: 3, method: "mcpServer/elicitation/request" }, channel);
    });
    await codex.run(request, recorder());
    expect(send.mock.calls.map(([frame]) => frame)).toMatchObject([
      { method: "initialized" },
      { method: sessionId ? "thread/resume" : "thread/start",
        params: { threadId: sessionId, sandbox: "workspace-write", approvalPolicy: "on-request" } },
      { method: "turn/start", params: { sandboxPolicy: { type: "workspaceWrite", networkAccess: false }, approvalPolicy: "on-request" } },
      { id: 1, result: { decision: "decline" } }, { id: 2, result: { permissions: {} } }, { id: 3, result: { action: "decline" } }
    ]);
  });
  it.each([{ scratch: true }, { sessionId: "previous", handoff: "prior dialogue" }, {}])("keeps CLI permissions and user input for %j", async options => {
    const request = { binary: "unused", cwd: process.cwd(), prompt: "test", model: "chosen", thinking: "high", ...options };
    const claude = new ClaudeAdapter();
    const exchange = vi.spyOn(claude, "exchange").mockResolvedValue(undefined);
    await claude.run(request, recorder());
    const args = exchange.mock.calls[0]![1];
    const text = promptWithHandoff(request);
    expect(exchange.mock.calls[0]![2]).toMatchObject({ message: { role: "user", content: [{ type: "text", text }] } });
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("bypassPermissions");
    if ("sessionId" in options) expect(args[args.indexOf("--resume") + 1]).toBe(options.sessionId);
    expect(args[args.indexOf("--model") + 1]).toBe(request.model);
    expect(args[args.indexOf("--effort") + 1]).toBe(request.thinking);
    expect(args).not.toContain("--tools");
    expect(args).not.toContain("--strict-mcp-config");

    const codex = new CodexAdapter(), send = vi.fn();
    vi.spyOn(codex, "exchange").mockImplementation(async (_, __, ___, handle) => {
      const channel = { send, done: vi.fn(), started: vi.fn() };
      handle({ id: 1 }, channel);
      handle({ id: 2, result: { thread: { id: "t" } } }, channel);
    });
    const observer = recorder();
    await codex.run(request, observer);
    expect(send.mock.calls.map(([frame]) => frame)).toMatchObject([
      { method: "initialized" },
      { method: "sessionId" in options ? "thread/resume" : "thread/start",
        params: { sandbox: "danger-full-access", approvalPolicy: "never", model: request.model,
          threadId: "sessionId" in options ? options.sessionId : undefined } },
      { method: "turn/start", params: { threadId: "t", model: request.model, effort: request.thinking,
        input: [{ type: "text", text }], sandboxPolicy: { type: "dangerFullAccess" }, approvalPolicy: "never" } }
    ]);
    expect(observer.session).not.toHaveBeenCalled();
  });
  it("switches Claude from startup timeout to wait reporting at init", async () => {
    const claude = new ClaudeAdapter();
    vi.spyOn(claude, "exchange").mockImplementation(async (_, __, ___, handle) => {
      const channel = { send: vi.fn(), done: vi.fn(), started: vi.fn() };
      handle({ type: "system", subtype: "init", session_id: "c" }, channel);
      expect(channel.started).toHaveBeenCalledOnce();
    });
    await claude.run({ binary: "unused", cwd: process.cwd(), prompt: "test" }, recorder());
  });
  it("publishes a Codex session ID only after turn/start so an immediate stop can resume", async () => {
    const observer = recorder();
    const codex = new CodexAdapter();
    vi.spyOn(codex, "exchange").mockImplementation(async (_, __, ___, handle) => {
      const channel = { send: vi.fn(), done: vi.fn(), started: vi.fn() };
      handle({ id: 2, result: { thread: { id: "thread-1" } } }, channel);
      expect(observer.session).not.toHaveBeenCalled();
      expect(channel.started).not.toHaveBeenCalled();
      handle({ id: 3, result: { turn: { id: "turn-1" } } }, channel);
      expect(channel.started).toHaveBeenCalledOnce();
    });
    await codex.run({ binary: "unused", cwd: process.cwd(), prompt: "test" }, observer);
    expect(observer.session).toHaveBeenCalledWith("thread-1");
  });
  it("preserves native tool names, inputs and long multiline outputs", () => {
    const observer = recorder(), claude = claudeStream(observer), codex = codexStream(observer);
    const input = { command: "echo test", description: "test" }, output = "原文".repeat(1024) + "\nend\n";
    claude({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", id: "a", input }] } });
    claude({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: output }] } });
    const item = { type: "commandExecution", id: "b", command: input.command };
    codex("item/started", { item });
    codex("item/completed", { item: { ...item, aggregatedOutput: output } });
    expect(observer.events).toMatchObject([
      { name: "Bash", summary: JSON.stringify(input) }, { summary: output },
      { name: "commandExecution", summary: input.command }, { summary: output }
    ]);
  });
});

it("targets the exact Codex turn and waits for steer acknowledgement", async () => {
  const codex = new CodexAdapter(), send = vi.fn();
  const steering: import("../src/runtime/types").Steering = {};
  vi.spyOn(codex, "exchange").mockImplementation(async (_, __, ___, handle) => {
    const channel = { send, done: vi.fn(), started: vi.fn() };
    handle({ id: 2, result: { thread: { id: "t" } } }, channel);
    handle({ id: 3, result: { turn: { id: "active" } } }, channel);
    const pending = steering.send!("keep");
    expect(send).toHaveBeenLastCalledWith({ id: 4, method: "turn/steer", params: {
      threadId: "t", expectedTurnId: "active", input: [{ type: "text", text: "keep", text_elements: [] }]
    } });
    handle({ id: 4, method: "item/commandExecution/requestApproval" }, channel);
    expect(send).toHaveBeenLastCalledWith({ id: 4, result: { decision: "decline" } });
    handle({ id: 4, result: { turnId: "active" } }, channel);
    await pending;
  });
  await codex.run({ binary: "", cwd: "", prompt: "edit", handoff: "prior dialogue", steering }, recorder());
  expect(steering.send).toBeUndefined();
});

/** @vitest-environment happy-dom */
import { readFileSync } from "node:fs";
import { act } from "preact/test-utils";
import { render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentStatus, waitingForResponse, type Message, type ToolStep } from "../src/core/types";
import { codexStream } from "../src/runtime/codexAdapter";
import { claudeStream } from "../src/runtime/claudeAdapter";
import { runTurn } from "../src/runtime/runTurn";
import { answerText, Elapsed, followBottom, trackScroll, ReplyBody, processLength, preserveReadingPosition } from "../src/ui/reply";
import { displayCommand, elapsedText, liveActivityInfo, liveStatus, liveThoughtLine, stepSummaryText, toolAction, toolIcon, toolSummary } from "../src/ui/toolSummary";

const root = document.createElement("div");
const actions = { attach: vi.fn(), remove: vi.fn(), preview: vi.fn(), report: vi.fn() };
const find = (selector: string) => root.querySelector<HTMLElement>(selector);
const click = (selector: string) => act(() => find(selector)!.click());
function openDetails(selector: string) {
  const details = root.querySelector<HTMLDetailsElement>(selector)!;
  act(() => {
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
}
function trace(overrides: Partial<Message>, isLatest = false) {
  const message: Message = {
    id: "reply", role: "assistant", text: "回答", at: Date.now() - 3000,
    segments: [{ type: "thinking", text: "思考" }, { type: "text", text: "回答" }], ...overrides
  };
  act(() => render(<ReplyBody header chatRow isLatest={isLatest} message={message} streaming source="笔记.md" actions={actions}
    chatActions={message.status ? { quote: vi.fn(), retry: vi.fn() } : undefined} />, root));
}
afterEach(() => act(() => render(null, root)));

describe("turn activity", () => {
  it("clears the elapsed interval on unmount", () => {
    vi.useFakeTimers();
    try {
      const timers = vi.getTimerCount();
      act(() => render(<Elapsed at={Date.now()} />, root));
      act(() => { vi.advanceTimersByTime(2000); });
      expect(find(".miao-elapsed")?.textContent).toBe("2 秒");
      expect(vi.getTimerCount()).toBe(timers + 1);
      act(() => render(null, root));
      expect(vi.getTimerCount()).toBe(timers);
    } finally { vi.useRealTimers(); }
  });

  it("transfers focus to the work toggle when the live button disappears", () => {
    document.body.append(root);
    try {
      trace({ segments: [{ type: "thinking", text: "检查文件" }] });
      find(".miao-live-activity")!.focus();
      click(".miao-live-activity");
      expect(find(".miao-live-activity")).toBeNull();
      expect(document.activeElement).toBe(find('.miao-work-toggle[aria-expanded="true"]'));
    } finally { root.remove(); }
  });

  it("keeps a single clock through waiting and reconnecting, then switches to the terminal state", () => {
    for (const segments of [[], [{ type: "thinking" as const, text: "work" }]]) {
      trace({ [waitingForResponse]: true, retrying: true, segments });
      expect(find(".miao-live-activity-text.is-thought")?.textContent).toBe("还在想…");
      expect(root.querySelectorAll(".miao-elapsed")).toHaveLength(1);
      expect(find(".miao-turn-fold-head")?.textContent).toContain("处理中 ");
      trace({ retrying: true, segments });
      expect(find(".miao-live-activity")?.textContent).toBe("重新连一下…");
      trace({ [waitingForResponse]: true, status: "error", segments });
      expect(find('.miao-turn-fold[data-status="error"] .miao-progress-name')?.textContent).toBe("未能完成");
      expect(find(".miao-live-activity, .miao-elapsed")).toBeNull();
    }
  });

  it("shows provider metadata transiently and avoids stale activity over streaming prose", () => {
    const metadata = { [agentStatus]: "compacting" };
    trace(metadata);
    expect(find(".miao-live-activity")?.textContent).toBe("compacting");
    expect(JSON.stringify(metadata)).toBe("{}");
    trace({ segments: [], text: "", at: NaN });
    expect(find("div.miao-live-activity")?.textContent).toBe("正在思考…");
    expect(find(".miao-run-status")?.textContent).toBe("处理中…");
    expect(find(".miao-elapsed, time")).toBeNull();
    const group = { type: "tools" as const, steps: [{ id: "1", name: "Read", input: '{"file_path":"folder/file.md"}' },
      { id: "2", name: "edit", input: "", failed: true }] };
    expect(liveStatus([group], "")).toBe("阅读");
    expect(liveActivityInfo([group], "")).toEqual({ icon: "eye", label: "阅读 file.md", isThought: false });
    trace({ segments: [group, { type: "text", text: "回答" }] });
    expect(find(".miao-live-activity")).toBeNull();
  });

  it("counts pending agents across groups and opens the log from a thought", () => {
    const segments: Message["segments"] = [
      { type: "tools", steps: [{ id: "a", name: "Agent", input: "" }, { id: "b", name: "wait", input: "", output: "" }] },
      { type: "text", text: "先核对" },
      { type: "tools", steps: [{ id: "w", name: "wait_agent", input: "" }, { id: "c", name: "collabAgentToolCall", input: "" }, { id: "d", name: "wait", input: "", failed: true }] },
      { type: "thinking", text: "## 检查\n**准备结论**" }
    ];
    trace({ segments });
    expect(find(".miao-message-label .miao-work-toggle, .miao-message-label time")).toBeNull();
    expect(find('.miao-message-label + .miao-turn-fold[data-status="running"] .miao-work-toggle')?.textContent).toMatch(/处理中 \d+ 秒 · 2 个子任务/);
    expect(find(".miao-turn-fold-head > time")).toBeTruthy();
    expect(find(".miao-live-activity")?.textContent).toBe("准备结论");
    click("button.miao-live-activity");
    expect(find(".miao-live-activity, .miao-work-note")).toBeNull();
    expect(find(".miao-thought-title")?.textContent).toBe("思路");
    expect(find(".miao-reply-segment")?.textContent).toBe("先核对");
    click(".miao-work-toggle");
    expect(find(".miao-work-content")).toBeNull();
  });

  it("keeps narration and ordered tool groups inside the fold, with the final answer below", () => {
    trace({ status: "done", durationMs: 556000, segments: [
      { type: "text", text: "先核对" },
      { type: "tools", steps: [{ id: "1", name: "Read", input: "a.md" }] },
      { type: "text", text: "再搜索" },
      { type: "tools", steps: [{ id: "2", name: "grep", input: "b" }] },
      { type: "thinking", text: "过程" },
      { type: "text", text: "回答" }
    ] });
    expect(find(".miao-work-toggle")?.textContent).toBe("用时 9 分 16 秒");
    expect(find(".miao-work-content")).toBeNull();
    click(".miao-work-toggle");
    expect([...root.querySelectorAll(".miao-work-content > *")].map(n => n.className))
      .toEqual(["miao-work-note", "miao-trace-summary", "miao-work-note", "miao-trace-summary", "miao-thought"]);
    expect(find('.miao-turn-fold[data-has-body="true"] + .miao-reply-segment')?.textContent).toBe("回答");
    expect(find(".miao-work-content")?.textContent).not.toContain("回答");
    expect(find(".miao-tool-step")).toBeNull();
    expect(find(".miao-answer-tools.is-always")).toBeNull();
    trace({ status: "done" }, true);
    expect(find(".miao-answer-tools.is-always")).toBeTruthy();
    expect(find(".miao-work-toggle")?.textContent).toBe("思考与步骤");
  });

  it("keeps the last real answer visible and quotable through trailing tools and whitespace", () => {
    const blank = { type: "text" as const, text: "\n" };
    const tools = { type: "tools" as const, steps: [{ id: "1", name: "Read", input: "a.md" }] };
    const message: Message = { id: "m", role: "assistant", at: 1, status: "done", text: "回答\n",
      segments: [{ type: "text", text: "回答" }, tools, blank] };
    expect(processLength(message.segments!)).toBe(0);
    expect(answerText(message)).toBe("回答");
    trace(message);
    expect(find('.miao-turn-fold[data-has-body="true"] + .miao-reply-segment')?.textContent).toBe("回答");
    click(".miao-work-toggle");
    expect(find(".miao-work-note")).toBeNull();
    expect(find(".miao-trace-summary")).toBeTruthy();
    trace({ status: "done", text: "\n", segments: [blank, tools, blank] });
    expect(find('.miao-turn-fold[data-has-body="false"]')).toBeTruthy();
    expect(find(".miao-reply-segment, .miao-work-note")).toBeNull();
    trace({ status: "done", segments: [blank, tools, { type: "text", text: "回答" }, blank] });
    expect(find(".miao-work-note")).toBeNull();
    expect(root.querySelectorAll(".miao-reply-segment")).toHaveLength(1);
  });

  it("keeps text-only history static and handles interrupted replies without steps", () => {
    const text = { type: "text" as const, text: "回答" };
    trace({ status: "done", durationMs: 47560, segments: [text] });
    expect(find(".miao-turn-fold")).toBeNull();
    expect(find(".miao-message-label time")).toBeTruthy();
    trace({ status: "stopped", durationMs: 65000, text: "", segments: [] });
    expect(find('.miao-turn-fold[data-has-body="false"] .miao-run-status')?.textContent).toBe("已停下 · 1 分 5 秒");
    expect(find(".miao-answer-tools.is-always")).toBeTruthy();
    trace({ status: "error", durationMs: 3300, text: "", segments: [], error: "oops" });
    expect(find('.miao-turn-fold[data-has-body="true"] .miao-run-status')?.textContent).toBe("未能完成 · 3 秒");
    expect(find(".miao-answer-tools.is-always")).toBeTruthy();
    expect(elapsedText(3300)).toBe("3 秒");
    expect(processLength([{ type: "thinking", text: "过程" }, text, text])).toBe(1);
    expect(processLength([text, { type: "tools", steps: [] }])).toBe(0);
    expect(processLength([])).toBe(0);
  });

  it("draws the divider only above a body and reserves the error color for failed turns", () => {
    const style = document.createElement("style");
    style.textContent = ":root { --text-error: red; }" + readFileSync("src/styles.css", "utf8");
    document.head.append(style);
    document.body.append(root);
    root.className = "miao-docked-view";
    try {
      trace({ status: "done" });
      const toggleColor = () => getComputedStyle(find(".miao-work-toggle")!).color;
      const normal = toggleColor();
      // happy-dom does not parse color-mix in the border shorthand.
      expect(style.textContent).toMatch(/\.miao-turn-fold\[data-has-body="true"\]\s*\{[^}]*border-bottom: 1px solid/);
      expect(getComputedStyle(find(".miao-turn-fold")!).paddingBottom).toBe("8px");
      trace({ status: "error", error: "error" });
      expect(toggleColor()).not.toBe(normal);
      trace({ status: "stopped", segments: [], text: "" });
      expect(getComputedStyle(find(".miao-turn-fold")!).paddingBottom).not.toBe("8px");
    } finally {
      root.remove();
      root.className = "";
      style.remove();
    }
  });
});

describe("tool activity", () => {
  it("summarizes Codex file changes and collaboration events from the runtime timeline", async () => {
    const { segments } = await runTurn(async (_, observer) => {
      const accept = codexStream(observer);
      accept("item/started", { item: { type: "fileChange", id: "files", changes: [
        { path: "src/a.ts", diff: "private" }, { path: "src/a.ts", diff: "other" }, { path: "b.ts", diff: "diff" }
      ] } });
      for (const tool of ["spawnAgent", "sendInput", "wait"]) {
        accept("item/started", { item: { type: "collabAgentToolCall", id: tool, tool, prompt: tool === "wait" ? undefined : "Check\nprivate" } });
      }
      for (const kind of ["started", "interacted", "completed"]) {
        const item = { type: "subAgentActivity", id: kind, kind, agentPath: "/root/first" };
        accept("item/started", { item });
        accept("item/completed", { item });
      }
    }, { prompt: "", images: [], signal: new AbortController().signal }, vi.fn());
    const group = segments[0];
    if (group?.type !== "tools") throw new Error("missing tool group");
    const { steps } = group;
    expect(steps.map(stepSummaryText)).toEqual(["src/a.ts +1", "Check", "Check", "", "first", "first", "first"]);
    expect(toolSummary(steps, false)).toMatchObject({ label: "修改了 2 个文件、协作了子任务", activeSubagents: 2 });
    expect(liveActivityInfo([{ type: "tools", steps: steps.slice(0, 1) }], "")?.label).toBe("修改 a.ts +1");
    trace({ segments });
    expect(find(".miao-work-toggle")?.textContent).toContain("2 个子任务");
    click(".miao-live-activity");
    openDetails(".miao-trace-summary");
    expect(find(".miao-tool-track")?.textContent).not.toMatch(/[{\[]|private/);
    expect([...root.querySelectorAll(".miao-step-name")].slice(1).map(el => el.textContent))
      .toEqual(["启动子任务", "通知子任务", "等待子任务", "启动子任务", "通知子任务", "子任务完成"]);
    openDetails(".miao-tool-step:nth-child(4)");
    expect(find(".miao-tool-step:nth-child(4)")?.textContent).toBe("等待子任务");
    openDetails(".miao-tool-step:nth-child(5)");
    expect(find(".miao-step-detail pre")?.textContent).toBe("first");
  });

  it("keeps external Codex MCP calls out of subagent activity and counts", async () => {
    const { segments } = await runTurn(async (_, observer) => {
      const accept = codexStream(observer);
      accept("item/started", { item: { type: "mcpToolCall", id: "m1", server: "slack", tool: "send_message", arguments: { text: "hi" } } });
      accept("item/started", { item: { type: "mcpToolCall", id: "m2", server: "ci", tool: "wait", arguments: {} } });
      accept("item/started", { item: { type: "mcpToolCall", id: "m3", tool: "mcp__ci__task", arguments: {} } });
    }, { prompt: "", images: [], signal: new AbortController().signal }, vi.fn());
    const group = segments[0];
    if (group?.type !== "tools") throw new Error("missing tool group");
    expect(group.steps).toHaveLength(3);
    for (const step of group.steps) {
      expect(toolAction(step.name, step.server)).toBe("other");
      const current = [{ type: "tools" as const, steps: [step] }];
      expect(liveStatus(current, "")).toBe(step.name);
      expect(liveActivityInfo(current, "")).toMatchObject({ icon: "tool", label: step.name });
      expect(stepSummaryText(step)).not.toContain("子任务");
    }
    expect(toolSummary(group.steps, false)).toMatchObject({ icon: "tool", pending: 3, activeSubagents: 0 });
    trace({ segments });
    expect(find(".miao-work-toggle")?.textContent).not.toContain("个子任务");
    expect(find(".miao-live-activity")?.textContent).not.toContain("正在协作子任务…");
    click(".miao-live-activity");
    openDetails(".miao-trace-summary");
    expect(find(".miao-trace-summary")?.textContent).not.toContain("协作了子任务");
    expect([...root.querySelectorAll(".miao-step-name")].map(el => el.textContent)).toEqual(["send_message", "wait", "mcp__ci__task"]);
  });

  it("reserves agent aliases for local tools and internal MCP servers", () => {
    for (const name of ["agent", "spawn_agent", "delegate_task", "invoke_subagent", "wait_agent", "close_agent", "sendInput", "resumeAgent"]) {
      expect(toolAction(name, "ci")).toBe("other");
      expect(toolIcon("mcp__ci_tools__" + name)).toBe("tool");
      expect(liveStatus([{ type: "tools", steps: [{ id: name, name, server: "ci", input: "" }] }], "")).toBe(name);
      expect(toolAction(name, " T3-Code ")).toBe("subagent");
    }
    expect(toolAction("mcp__t3-code__send_message")).toBe("subagent");
    expect(toolAction("mcp__ci__task", " ")).toBe("other");
    expect(toolAction("Bash", "docs")).toBe("command");
  });

  it("prioritizes Claude search patterns and web addresses over scope and prompts", async () => {
    const { segments } = await runTurn(async (_, observer) => {
      claudeStream(observer)({ type: "assistant", message: { content: [
        { type: "tool_use", id: "g", name: "Grep", input: { pattern: "needle", path: "src" } },
        { type: "tool_use", id: "f", name: "WebFetch", input: { url: "https://example.org", prompt: "private" } }
      ] } });
    }, { prompt: "", images: [], signal: new AbortController().signal }, vi.fn());
    const group = segments[0];
    if (group?.type !== "tools") throw new Error("missing tool group");
    expect(group.steps.map(stepSummaryText)).toEqual(["needle", "https://example.org"]);
  });

  it("keeps empty ACP inputs and incomplete or unrecognized JSON off summary and activity lines", () => {
    for (const input of ["{}", " []", "  {invalid", '[{"diff":"private"}]', '{"unknown":"private"}']) {
      for (const name of ["execute", "Read", "Edit", "Grep", "WebFetch", "imageView", "unknown"]) {
        const step = { id: "x", name, input };
        expect(stepSummaryText(step)).toBe("");
        const label = liveActivityInfo([{ type: "tools", steps: [step] }], "")?.label;
        expect(label).not.toMatch(/[{\[]|private/);
        if (name === "execute") expect(label).toBe("正在运行命令…");
      }
    }
  });

  it.each(["execute", "unknown"])("omits empty ACP input but preserves output when expanding %s", name => {
    const step = { id: "empty", name, input: " {} ", output: "result" };
    trace({ status: "done", segments: [{ type: "tools", steps: [step] }] });
    click(".miao-work-toggle");
    openDetails(".miao-trace-summary");
    openDetails(".miao-tool-step");
    expect(find(".miao-tool-step")?.textContent).not.toMatch(/\$|\{\}|输入|Input/);
    expect(find(".miao-tool-step pre")?.textContent).toBe("result");
  });

  it("counts distinct paths across edits and only reports one agent for concurrent waits alone", () => {
    const step = { id: "a", name: "edit", input: "", target: "a.md" };
    const edits = [step, { ...step, target: undefined, input: '{"changes":[{"path":"a.md"}]}' }];
    expect(toolSummary(edits, true).label).toBe("修改了 1 个文件");
    expect(toolSummary([...edits, { ...step, target: undefined }], true).label).toBe("修改了 3 处");
    const array = { ...step, target: undefined, input: '[null,{"file":"a.md"},{"filePath":"b.md"}]' };
    expect(stepSummaryText(array)).toBe("a.md +1");
    expect(toolSummary([...edits, array], true).label).toBe("修改了 2 个文件");
    const waits = ["wait", "wait_agent", "mcp__slack__send_message"].map(name => ({ id: name, name, input: "" }));
    expect(toolSummary(waits, false)).toMatchObject({ activeSubagents: 1, pending: 3 });
    trace({ segments: [{ type: "tools", steps: waits }] });
    expect(find(".miao-work-toggle")?.textContent).toContain("1 个子任务");
  });

  it("selects by priority, displays in original order and preserves unknown tools", () => {
    const steps = ["Grep", "read", "Bash", "commandExecution", "mcp__magpie__search", "other", "edit_file"]
      .map((name, i) => ({ id: String(i), name, input: "cat file", output: "" }));
    expect(toolSummary(steps, true)).toMatchObject({ label: "执行了 2 条命令、修改了 1 处 等 7 步", icon: "pencil" });
    expect(toolSummary([{ ...steps[2]!, server: "docs" }], true).label).toBe("执行了 1 条命令");
    const other = ["v/a", "v/b", "v/a", "v/c"].map(name => ({ name, id: name, input: "" }));
    expect(toolSummary(other, true).label).toBe("v/a × 2、v/b 等 4 步");
    expect(toolSummary([], true)).toMatchObject({ label: "", icon: "tool", pending: 0, failed: 0 });
  });

  it("keeps failures out of the group label but accessible and visible on the step", () => {
    const steps = [{ id: "1", name: "Read", input: "a" }, { id: "2", name: "Bash", input: "", failed: true }];
    const label = "阅读了 1 处内容、执行了 1 条命令";
    expect(toolSummary(steps, false)).toMatchObject({ label, ariaLabel: label + "（1 项失败）（1 项进行中）", running: true, pending: 1 });
    expect(toolSummary(steps, true)).toMatchObject({ label, ariaLabel: label + "（1 项失败）", running: false });
    trace({ status: "done", segments: [{ type: "tools", steps }] });
    click(".miao-work-toggle");
    const summary = find(".miao-trace-summary > summary")!;
    expect(summary.classList.contains("is-failed")).toBe(false);
    expect(summary.textContent).toBe(label);
    expect(summary.getAttribute("aria-label")).toContain("1 项失败");
    openDetails(".miao-trace-summary");
    expect(find(".miao-step-status.is-failed")?.getAttribute("aria-label")).toBe("失败");
    expect(find(".miao-step-name + .miao-step-input + .miao-step-fail-mark svg")).toBeTruthy();
  });

  it.each([
    ["MCP__x/EXEC_COMMAND", "command", "terminal"], ["agent/mcp__miao__miao_note_read", "read", "eye"],
    ["fileChange", "edit", "pencil"], ["rg", "search", "search"], ["webSearch", "web", "globe"],
    ["view_image", "image", "image"], ["wait_agent", "subagent", "bot"], ["memory_search", "memory", "brain"],
    ["mcp__slack__send_message", "other", "tool"], ["send_message", "subagent", "bot"],
    ["linear/send_message", "other", "tool"], ["miao/send_message", "subagent", "bot"],
    ["t3/send_message", "subagent", "bot"], ["t3-code/send_message", "subagent", "bot"],
    ["mcp__miao__send_message", "subagent", "bot"], ["mcp__t3__send_message", "subagent", "bot"],
    ["resumeAgent", "subagent", "bot"], ["closeAgent", "subagent", "bot"],
    ["miao_comment", "note", "messageSquare"], ["vendor/自定义工具", "other", "tool"]
  ])("classifies %s and chooses its icon", (name, kind, icon) => {
    expect(toolAction(name)).toBe(kind);
    expect(toolIcon(name)).toBe(icon);
  });

  it("extracts readable fields without exposing subagent JSON", () => {
    const step: ToolStep = { id: "a", name: "subAgentActivity", input: '{"kind":"started"}' };
    expect(stepSummaryText(step)).toBe("");
    expect(stepSummaryText({ ...step, input: '{"tool":"wait"}' })).toBe("");
    expect(stepSummaryText({ ...step, input: JSON.stringify({ prompt: "Inspect\nprivate", agentPath: "/root/first" }) })).toBe("Inspect");
    expect(stepSummaryText({ ...step, input: '{"agent_path":"/root/write"}', target: "fallback" })).toBe("write");
    expect(stepSummaryText({ ...step, input: '{"agent":"/review"}' })).toBe("review");
    expect(stepSummaryText({ ...step, target: "fallback\nprivate" })).toBe("fallback");
    expect(stepSummaryText({ ...step, input: '{"unknown":' })).not.toContain("{");
    expect(stepSummaryText({ ...step, name: "imageView", input: '{"path":"a.png"}' })).toBe("a.png");
    expect(stepSummaryText({ ...step, name: "edit", target: "b.md" })).toBe("b.md");
    expect(stepSummaryText({ ...step, name: "search", input: "a".repeat(150) })).toBe("a".repeat(139) + "…");
    trace({ status: "done", segments: [{ type: "tools", steps: [step] }] });
    click(".miao-work-toggle");
    openDetails(".miao-trace-summary");
    openDetails(".miao-tool-step");
    expect(find(".miao-tool-step")?.textContent).not.toContain("{");
  });

  it("prefers the latest heading, then the first sentence, and strips inline markup", () => {
    expect(liveThoughtLine("## First\ntext\n### Check [one](url) and **two**\nmore")).toBe("Check one and two");
    expect(liveThoughtLine("# First\n**Testing `code`**\nrest")).toBe("Testing code");
    expect(liveThoughtLine("\n  [Read](http://a.b)  *this* file. Then edit.")).toBe("Read this file.");
    expect(liveThoughtLine("1. 检查文件")).toBe("1. 检查文件");
    expect(liveThoughtLine("12. Check files. Then run.")).toBe("12. Check files.");
    expect(liveThoughtLine("先核对。再继续。")).toBe("先核对。");
    expect(liveThoughtLine("line one\nline two")).toBe("line one");
    expect(liveThoughtLine("x".repeat(160))).toHaveLength(140);
  });

  it("shows the command only in the shell block while its step is expanded", () => {
    const step = { id: "cmd", name: "bash", input: "ls missing", failed: true, durationMs: 1200 };
    trace({ status: "done", segments: [{ type: "tools", steps: [step] }] });
    click(".miao-work-toggle");
    openDetails(".miao-trace-summary");
    expect(find(".miao-step-input")?.textContent).toBe(step.input);
    openDetails(".miao-tool-step");
    expect(find('.miao-step-input[aria-hidden="true"]')?.textContent).toBe("");
    expect(find(".miao-step-input + .miao-step-fail-mark + small + svg")).toBeTruthy();
    expect(find(".miao-shell-prompt")?.textContent).toBe("$");
    expect(find(".miao-shell-code")?.textContent).toBe(step.input);
  });

  it("copies quoted arguments intact from the expanded command", async () => {
    const input = '"$HOME/bin/tool" "arg"';
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    try {
      trace({ status: "done", segments: [{ type: "tools", steps: [{ id: "cmd", name: "bash", input }] }] });
      click(".miao-work-toggle");
      openDetails(".miao-trace-summary");
      openDetails(".miao-tool-step");
      expect(find(".miao-shell-code")?.textContent).toBe(input);
      await act(async () => { find(".miao-shell-cmd > .miao-copy-message")!.click(); });
      expect(write).toHaveBeenCalledWith(input);
    } finally { write.mockRestore(); }
  });

  it("unwraps only complete shell words composed of quoted segments and escapes", () => {
    const input = `/bin/zsh -lc "rtk read /tmp/fxagent2.md --head-lines 7; rtk grep '"'^#'"' /tmp/fxagent2.md; rtk read /tmp/fxagent2.md --tail-lines 3"`;
    const command = "rtk read /tmp/fxagent2.md --head-lines 7; rtk grep '^#' /tmp/fxagent2.md; rtk read /tmp/fxagent2.md --tail-lines 3";
    expect(displayCommand(input)).toBe(command);
    expect(stepSummaryText({ id: "cmd", name: "commandExecution", input })).toBe(command);
    expect(displayCommand("sh -c 'echo'\\ 'a'\\\n\"b\"")).toBe("echo ab");
    for (const raw of ['/bin/zsh -lc "echo hi" extra', "sh -c 'echo'bare", "sh -c 'echo'\\", "sh -c 'echo'\"unfinished"]) {
      expect(displayCommand(raw)).toBe(raw);
    }
  });

  it("unwraps provider commands without losing multiline shell text and toggles the clamp", () => {
    const cmd = "echo one\necho two\necho three\necho four\necho five";
    for (const key of ["cmd", "command", "CommandLine"]) {
      expect(displayCommand(JSON.stringify({ [key]: "/bin/zsh -lc '" + cmd + "'" }))).toBe(cmd);
    }
    expect(displayCommand('/bin/bash -c "ls -la"')).toBe("ls -la");
    expect(displayCommand('/bin/zsh -lc "echo \\"hi\\""')).toBe('echo "hi"');
    expect(displayCommand("/usr/bin/bash -c 'it'\\''s'")).toBe("it's");
    expect(displayCommand("/opt/homebrew/bin/zsh -lc 'ls'")).toBe("ls");
    expect(displayCommand('bash -lc "echo \\\\ \\$x \\\x60 \\q a\\\nb"')).toBe('echo \\ $x \x60 \\q ab');
    for (const raw of ['"$HOME/bin/tool" "arg"', " /bin/dash -c pwd ", "sh -c 'ls' 'arg'", "sh -c 'ls'&& pwd",
      'bash -c "echo hi" "arg"', 'sh -c "unfinished\\"', "'no wrapper'", "sh -c 'unterminated"]) {
      expect(displayCommand(raw)).toBe(raw.trim());
    }
    expect(displayCommand(" {invalid ")).toBe("{invalid");
    const step = { name: "exec_command", id: "cmd", input: JSON.stringify({ cmd }), output: "one\ntwo" };
    expect(stepSummaryText(step)).toBe(cmd.replaceAll("\n", " "));
    trace({ status: "done", segments: [{ type: "tools", steps: [step] }] });
    click(".miao-work-toggle");
    openDetails(".miao-trace-summary");
    openDetails(".miao-tool-step");
    expect(find(".miao-shell-code.is-clamped")?.textContent).toBe(cmd);
    expect(find(".miao-shell-out")?.textContent).toBe(step.output);
    expect(find(".miao-shell-main > .miao-shell-code + .miao-shell-more")?.textContent).toBe("展开更多");
    click(".miao-shell-more");
    expect(find(".miao-shell-code.is-clamped")).toBeNull();
    expect(find(".miao-shell-more")?.textContent).toBe("收起");
    click(".miao-shell-more");
    expect(find(".miao-shell-code.is-clamped")).toBeTruthy();
  });
});

it("folds long user messages in chat, leaving short and standalone prose untouched", () => {
  const draw = (text: string, chatRow = true) => act(() => render(<ReplyBody chatRow={chatRow} actions={actions} source=""
    message={{ role: "user", id: "user", at: 1, text }} />, root));
  draw("短消息");
  expect(find(".miao-user-fold-toggle")).toBeNull();
  for (const text of ["字".repeat(501), "short\n".repeat(11)]) {
    draw(text, false);
    expect(find(".miao-user-fold-toggle")).toBeNull();
    draw(text);
    expect(find(".miao-user-body.is-folded .miao-prose")?.textContent).toBe(text);
    expect(find(".miao-user-fold-toggle")?.textContent).toBe("展开全部");
    click(".miao-user-fold-toggle");
    expect(find(".miao-user-body.is-folded")).toBeNull();
    expect(find(".miao-user-fold-toggle")?.textContent).toBe("收起");
    click(".miao-user-fold-toggle");
    expect(find(".miao-user-body.is-folded")).toBeTruthy();
  }
});

it.each(["miao-live-activity", "miao-shell-more", "miao-user-fold-toggle"])("suspends auto-follow on %s", className => {
  const target = document.createElement("button");
  target.className = className;
  const nearBottom = { current: true };
  preserveReadingPosition({ currentTarget: root, target } as unknown as MouseEvent, nearBottom, 48);
  expect(nearBottom.current).toBe(false);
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
  function mount(chatRow = false) {
    const host = document.createElement("div");
    const markdown = vi.fn(() => () => {});
    const actions = { attach: vi.fn(), remove: vi.fn(), preview: vi.fn(), report: vi.fn(), markdown };
    function draw(text: string, status?: Message["status"], streaming = true) {
      const message: Message = { id: "answer", role: "assistant", at: 1, text, status,
        segments: [{ type: "thinking", text: "过程" }, { type: "text", text }] };
      act(() => render(<ReplyBody chatRow={chatRow} message={message} source="笔记.md" actions={actions} streaming={streaming} />, host));
    }
    return { host, draw, markdown };
  }

  it.each([true, false])("streams 500 updates and formats the final answer once (chatRow=%s)", chatRow => {
    const { host, draw, markdown } = mount(chatRow);
    let text = "";
    for (let i = 0; i < 500; i++) {
      text += "**一段比较长的回复**\n";
      draw(text);
    }
    if (chatRow) expect(host.querySelector(".miao-markdown")?.textContent).toContain("一段比较长的回复");
    else expect(host.querySelector(".miao-prose")?.textContent).toBe(text);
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

it.each([1, 2])("retains streaming prose across tools (%i rounds) and only quotes the final answer after rendering", groups => {
  const host = document.createElement("div");
  let ready: (() => void) | undefined;
  const markdown = vi.fn((text: string, el: HTMLElement, _: string, done?: () => void) => {
    ready = done;
    el.textContent = text;
    return () => {};
  });
  const actions = { markdown, attach: vi.fn(), remove: vi.fn(), report: vi.fn() };
  const quote = vi.fn();
  const segments: NonNullable<Message["segments"]> = [{ type: "text", text: "先核对" }];
  const message: Message = { id: "reply", role: "assistant", at: 1, text: "先核对", segments };
  const draw = () => act(() => render(<ReplyBody chatRow header message={message} actions={actions} source=""
    streaming={!message.status} chatActions={message.status ? { quote, retry: vi.fn() } : undefined} />, host));
  const body = () => host.querySelector(".miao-reply-segment");
  const notes = () => [...host.querySelectorAll(".miao-work-note")].map(note => note.textContent);
  draw();
  const first = body();
  expect(first?.textContent).toBe("先核对");
  segments.push({ type: "tools", steps: [{ name: "Read", id: "1", input: "a" }] });
  draw();
  act(() => host.querySelector<HTMLButtonElement>(".miao-work-toggle")!.click());
  expect(body()).toBe(first);
  expect(host.querySelector(".miao-work-content .miao-trace-summary")).toBeTruthy();
  expect(notes()).toEqual([]);
  expect(host.textContent?.match(/先核对/g)).toHaveLength(1);
  if (groups === 2) {
    message.text += "再搜索";
    segments.push({ type: "text", text: "再搜索" }, { type: "tools", steps: [{ name: "Grep", id: "2", input: "b" }] });
    draw();
    expect(notes()).toEqual(["先核对"]);
    expect(body()?.textContent).toBe("再搜索");
    expect(host.querySelectorAll(".miao-reply-segment")).toHaveLength(1);
  }
  message.text += "最终回答";
  segments.push({ type: "text", text: "最终回答" });
  draw();
  const answer = body();
  const retired = groups === 2 ? ["先核对", "再搜索"] : ["先核对"];
  expect(notes()).toEqual(retired);
  expect(host.querySelectorAll(".miao-reply-segment")).toHaveLength(1);
  expect(answer?.textContent).toBe("最终回答");
  expect(markdown).not.toHaveBeenCalled();
  message.status = "done";
  draw();
  expect(notes()).toEqual(retired);
  expect(body()).toBe(answer);
  expect(host.querySelector(".miao-reply-segment > .miao-markdown:not([hidden])")?.textContent).toBe("最终回答");
  act(() => ready?.());
  expect(markdown).toHaveBeenCalledTimes(1);
  expect(body()).toBe(answer);
  expect(answer?.textContent).toBe("最终回答");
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

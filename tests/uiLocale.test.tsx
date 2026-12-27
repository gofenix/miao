/** @vitest-environment happy-dom */
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { setLanguage } from "../src/i18n";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";
import { DEFAULT_SETTINGS } from "../src/settingsModel";
import { SettingsPage, type SettingsAgentsHost } from "../src/ui/settingsAgents";
import { commentWhen, dayLabel, ReplyBody } from "../src/ui/reply";
import { elapsedText, liveActivityInfo, liveStatus, stepLabel, toolLabel, toolSummary } from "../src/ui/toolSummary";

afterEach(() => setLanguage("zh"));

it.each([
  ["en", "Full Access", "Not installed", "Last used"],
  ["zh", "完全访问权限", "未安装", "记住上次状态"]
])("renders settings, CLI status and permission controls in %s", (locale, access, missing, lastUsed) => {
  setLanguage(locale);
  const preferences = structuredClone(DEFAULT_SETTINGS);
  preferences.codexPath = "/private/user/bin/codex";
  const host: SettingsAgentsHost = {
    issueEnvironment: "Miao 0.1.4 · Obsidian 1.16.2 · macOS",
    preferences, fullAccess: true, enabledCount: 5, expanded: "pi",
    runtime: new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn(), preferences.defaults),
    availability: { pi: { status: "missing" }, claude: { status: "unknown" }, codex: { status: "unknown" },
      agy: { status: "unknown" }, opencode: { status: "unknown" } },
    change: vi.fn(), setExpanded: vi.fn(), setEnabled: vi.fn(), setPath: vi.fn(), setShowAuthors: vi.fn(),
    setDefault: vi.fn(), setFullAccess: vi.fn(), detect: vi.fn()
  };
  const root = document.createElement("div");
  act(() => render(<SettingsPage host={host} />, root));
  expect(root.textContent).toContain(lastUsed);
  expect(root.textContent).toContain(missing);
  const links = Array.from(root.querySelectorAll<HTMLAnchorElement>(".miao-feedback-links a"));
  expect(links.map(link => link.textContent)).toEqual(locale === "en"
    ? ["Report a bug", "Request a feature", "View issues"] : ["报告问题", "功能建议", "查看反馈"]);
  const issues = "https://github.com/gofenix/miao/issues";
  const bug = new URL(links[0]!.href);
  expect(bug.origin + bug.pathname).toBe(issues + "/new");
  expect([...bug.searchParams]).toEqual([["template", "bug.yml"], ["environment", host.issueEnvironment]]);
  expect(links[1]!.href).toBe(issues + "/new?template=feature.yml");
  expect(links[2]!.href).toBe(issues);
  for (const link of links) {
    expect(link.target).toBe("_blank");
    expect(link.rel).toBe("noopener noreferrer");
  }
  if (locale === "en") {
    expect(root.innerHTML).not.toMatch(/\p{Script=Han}/u);
    expect(root.textContent).toContain("outside your vault");
  }
  act(() => root.querySelector<HTMLElement>(`[role="switch"][aria-label="${access}"]`)!.click());
  expect(host.setFullAccess).toHaveBeenCalledWith(false);
  act(() => render(null, root));
});

it("localizes tool aliases and dates at render time without translating provider content", () => {
  setLanguage("en");
  expect(toolLabel("mcp__miao__miao_note_read")).toBe("Read note");
  expect(toolLabel("vendor/自定义工具")).toBe("vendor/自定义工具");
  expect(liveStatus([], "", "模型处理中")).toBe("模型处理中");
  expect(toolSummary([{ id: "x", name: "read_file", input: "" }], false)).toMatchObject({ label: "Read 1 file", ariaLabel: "Read 1 file (1 running)" });
  expect(elapsedText(3660000)).toBe("1h 1m");
  const at = new Date(2026, 2, 5).getTime();
  expect(commentWhen(at, at + 60000)).toBe("1 min ago");
  expect(dayLabel(at, at + 86400000 * 3)).toBe("Mar 5");
  setLanguage("zh");
  expect(toolLabel("mcp__miao__miao_note_read")).toBe("阅读笔记");
  expect(dayLabel(at, at + 86400000 * 3)).toBe("3月5日");
});

it("localizes collaboration, memory and edit summaries and empty shell inputs", () => {
  setLanguage("en");
  expect(["spawnAgent", "spawn_agent", "sendInput", "resumeAgent", "closeAgent", "close_agent"].map(name => toolLabel(name)))
    .toEqual(["Start subagent", "Start subagent", "Message subagent", "Resume subagent", "Close subagent", "Close subagent"]);
  expect([{ kind: "started" }, { kind: "completed" }, { kind: "interacted" }, { tool: "wait" }]
    .map(data => stepLabel({ id: "a", name: "subAgentActivity", input: JSON.stringify(data) })))
    .toEqual(["Started subagent", "Subagent completed", "Updated subagent", "Wait for subagent"]);
  const memory = ["memory_context", "memory_forget"].map(name => ({ name, id: name, input: "{}" }));
  expect(memory.map(step => toolLabel(step.name))).toEqual(["Memory context", "Forget memory"]);
  expect(toolSummary(memory, true).label).toBe("Used memory");
  const step = { id: "1", name: "edit", input: "{}" };
  expect(toolSummary([step], true).label).toBe("1 edit");
  expect(toolSummary([step, step], true).label).toBe("2 edits");
  expect(toolSummary([{ ...step, target: "a.md" }, { ...step, input: '{"path":"a.md"}' }], true).label).toBe("Edited 1 file");
  expect(liveActivityInfo([{ type: "tools", steps: [{ ...step, name: "execute" }] }], "")?.label).toBe("Running command…");
  setLanguage("zh");
  expect(memory.map(step => toolLabel(step.name))).toEqual(["读取记忆", "遗忘记忆"]);
  expect(toolSummary(memory, true).label).toBe("访问了记忆");
});

it("renders English change controls while preserving Chinese filenames and messages", () => {
  setLanguage("en");
  const root = document.createElement("div");
  const actions = { attach: vi.fn(), remove: vi.fn(), preview: vi.fn(), report: vi.fn() };
  act(() => render(<ReplyBody source="Draft.md" actions={actions} openFile={vi.fn()} undo={vi.fn()}
    message={{ id: "m", role: "assistant", text: "已改好。", at: 1, status: "done",
      changes: [{ path: "计划.md", kind: "modify" }, { path: "Notes.md", kind: "delete" }],
      fileUndo: [{ path: "计划.md", before: "a", after: "b" }] }} />, root));
  expect(root.textContent).toContain("已改好。");
  expect(root.textContent).toContain("Undo 1 file");
  act(() => root.querySelector<HTMLButtonElement>('[aria-label="Expand file list"]')!.click());
  expect(root.textContent).toContain("计划.md");
  expect(root.textContent).toContain("Deleted");
  expect(root.textContent).toContain("View change");
  act(() => render(null, root));
});

it.each([
  ["zh", "执行了 4 条命令、协作了子任务", "（2 项失败）", "（1 项进行中）"],
  ["en", "Ran 4 commands, worked with subagents", " (2 failed)", " (1 running)"]
])("merges subagent activity and waits without visual failure counts in %s", (locale, label, failed, pending) => {
  setLanguage(locale);
  const names = [...Array<string>(4).fill("Command"), ...Array<string>(5).fill("subAgentActivity"), ...Array<string>(4).fill("wait")];
  const steps = names.map((name, i) => ({ id: String(i), name, input: "", failed: i < 2, output: i === 12 ? undefined : "" }));
  expect(toolSummary(steps, false)).toEqual({
    label, ariaLabel: label + failed + pending, failed: 2, pending: 1, activeSubagents: 1, running: true, icon: "terminal"
  });
  expect(toolSummary(steps, true)).toMatchObject({ label, ariaLabel: label + failed, running: false });
});

it("lowercases subsequent English clauses while preserving custom tool names", () => {
  setLanguage("en");
  const summary = (...names: string[]) => toolSummary(names.map((name, i) => ({ name, id: String(i), input: "" })), true).label;
  expect(summary("Bash", "Bash", "Bash", "Bash", "wait", "spawnAgent", "read", "grep"))
    .toBe("Ran 4 commands, worked with subagents, +2 more");
  expect(summary("Bash", "MyTool")).toBe("Ran 1 command, MyTool");
  expect(summary("read", "Bash")).toBe("Read 1 file, ran 1 command");
});

it("uses English for live progress, completed duration and user folding", () => {
  setLanguage("en");
  const root = document.createElement("div");
  const actions = { attach: vi.fn(), remove: vi.fn(), report: vi.fn() };
  const step = { id: "a", name: "spawn_agent", input: "{}" };
  const message = { role: "assistant" as const, id: "r", at: Date.now(), text: "",
    segments: [{ type: "tools" as const, steps: [step] }] };
  act(() => render(<ReplyBody chatRow header streaming message={message} actions={actions} source="" />, root));
  expect(root.querySelector(".miao-work-toggle")?.textContent).toMatch(/Working for \d+s · 1 active agent/);
  expect(root.querySelector(".miao-live-activity")?.textContent).toBe("Working with subagents…");
  act(() => render(<ReplyBody chatRow header message={{ ...message, status: "done", durationMs: 65000 }} actions={actions} source="" />, root));
  expect(root.querySelector(".miao-work-toggle")?.textContent).toBe("Worked for 1m 5s");
  act(() => render(<ReplyBody chatRow message={{ role: "user", id: "u", at: 1, text: "long".repeat(200) }} actions={actions} source="" />, root));
  const toggle = root.querySelector<HTMLButtonElement>(".miao-user-fold-toggle")!;
  expect(toggle.textContent).toBe("Show more");
  act(() => toggle.click());
  expect(toggle.textContent).toBe("Show less");
  act(() => render(null, root));
});

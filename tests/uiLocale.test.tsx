/** @vitest-environment happy-dom */
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { setLanguage } from "../src/i18n";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";
import { DEFAULT_SETTINGS } from "../src/settingsModel";
import { SettingsPage, type SettingsAgentsHost } from "../src/ui/settingsAgents";
import { commentWhen, dayLabel, ReplyBody } from "../src/ui/reply";
import { elapsedText, liveStatus, toolLabel, toolSummary } from "../src/ui/toolSummary";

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
  expect(toolSummary([{ id: "x", name: "read_file", input: "" }], false).label).toBe("Read · 1 running");
  expect(elapsedText(3660000)).toBe("1h 1m");
  const at = new Date(2026, 2, 5).getTime();
  expect(commentWhen(at, at + 60000)).toBe("1 min ago");
  expect(dayLabel(at, at + 86400000 * 3)).toBe("Mar 5");
  setLanguage("zh");
  expect(toolLabel("mcp__miao__miao_note_read")).toBe("阅读笔记");
  expect(dayLabel(at, at + 86400000 * 3)).toBe("3月5日");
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

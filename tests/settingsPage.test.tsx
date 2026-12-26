/** @vitest-environment happy-dom */
import { render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { SettingsPage, type SettingsAgentsHost } from "../src/ui/settingsAgents";
import { DEFAULT_SETTINGS } from "../src/settingsModel";
import { AGENT_ORDER, RuntimeSelection, type AgentKind } from "../src/runtime/runtimeSelection";

it("keeps the settings page lazy, preserves inputs and only inspects enabled agents on demand", () => {
  const prefs = structuredClone(DEFAULT_SETTINGS);
  prefs.codexPath = "/test/codex";
  prefs.defaults.codex = { model: "vendor/nested/model", thinking: "high" };
  prefs.enabled.agy = false;
  const load = vi.fn(async () => ({ models: [], defaultEfforts: [] }));
  const runtime = new RuntimeSelection(Object.fromEntries(AGENT_ORDER.map(a => [a, load])),
    { agent: "pi", model: "", thinking: "" }, vi.fn(), prefs.defaults, { enabled: AGENT_ORDER.filter(a => a !== "agy") });
  const root = document.body.appendChild(document.createElement("div"));
  const draw = () => render(<SettingsPage host={{ ...host }} />, root);
  const host: SettingsAgentsHost = {
    issueEnvironment: "Miao 0.1.4 · Obsidian 1.16.2 · macOS",
    fullAccess: true, setFullAccess: vi.fn(),
    runtime, preferences: prefs, enabledCount: 4,
    availability: { pi: { status: "unknown" }, claude: { status: "unknown" }, codex: { status: "ready", version: "codex-cli 0.179.0", binary: "/test/codex" },
      agy: { status: "disabled" }, opencode: { status: "unknown" } },
    change: draw, detect: vi.fn(), setDefault: vi.fn(), setShowAuthors: vi.fn(), setPath: vi.fn(), setEnabled: vi.fn(),
    setExpanded: (agent, open) => { host.expanded = open ? agent : undefined; draw(); }
  };
  act(draw);
  const rows = root.querySelectorAll<HTMLButtonElement>(".miao-agent-toggle");
  expect(rows.length).toBe(5);
  const selector = root.querySelector<HTMLButtonElement>(".miao-runtime-selector .miao-pill")!;
  expect(selector.textContent).toBe("Pi");
  expect(selector.getAttribute("aria-label")).toBe("伙伴与模型 · Pi · 默认");
  expect(Array.from(root.querySelectorAll(".miao-agent-model"), el => el.textContent)).toEqual(["", "", "model · 高", "", ""]);
  expect(rows[2]!.querySelector(".miao-agent-model")?.getAttribute("title")).toBe("vendor/nested/model");
  expect(Array.from(root.querySelectorAll("h3"), el => el.textContent)).toEqual(["协作", "Agent", "界面", "权限与数据", "反馈"]);
  expect(root.textContent).not.toContain("未检测");
  expect(root.querySelectorAll(".miao-check-state")).toHaveLength(1);
  const head = root.querySelector(".miao-agent-row-head")!;
  const enabled = head.querySelector<HTMLElement>('[role="switch"]')!;
  act(() => enabled.click());
  expect(host.setEnabled).toHaveBeenCalledWith("pi", false);
  expect(rows[0]!.getAttribute("aria-expanded")).toBe("false");
  act(() => head.querySelector<HTMLElement>(".miao-agent-chevron")!.click());
  expect(rows[0]!.getAttribute("aria-expanded")).toBe("true");
  expect(root.querySelector(".miao-settings-select")?.textContent).toBe("默认");
  expect(Array.from(root.querySelectorAll(".miao-agent-row-body .setting-item-name"), el => el.textContent))
    .toEqual(["默认模型", "CLI 路径"]);
  expect(root.querySelector(".miao-path-row .setting-item-description")).toBeNull();
  act(() => rows[0]!.click());
  expect(rows[2]!.querySelector(".miao-check-state")?.textContent).toBe("v0.179.0");
  expect(root.querySelector(".miao-agent-row-body")).toBeNull();
  act(() => rows[0]!.click());
  act(() => rows[2]!.click());
  expect(root.querySelectorAll(".miao-agent-row-body").length).toBe(1);
  const path = root.querySelector<HTMLInputElement>(".miao-settings-path input")!;
  expect(path.value).toBe("/test/codex");
  expect(path.placeholder).toBe("自动查找");
  const model = root.querySelector<HTMLButtonElement>(".miao-settings-select")!;
  expect(model.textContent).toBe("model");
  expect(model.getAttribute("aria-label")).toBe("vendor/nested/model");
  const comment = root.querySelector<HTMLSelectElement>('select[aria-label="新建评论"]')!;
  act(() => {
    comment.value = "personal";
    comment.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(prefs.entryAgents.comment).toBe("personal");
  expect(root.textContent).toContain("之后仍可单独发给某位搭档");
  const scene = root.querySelector<HTMLSelectElement>('select[aria-label="AI 写作"]')!;
  act(() => {
    scene.value = "claude";
    scene.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(root.querySelector(".miao-entry-settings summary")?.textContent).toContain("AI 写作 · Claude Code");
  expect(root.querySelector(".miao-path-row .setting-item-description")?.textContent).toBe("/test/codex");
  path.focus();
  path.value = "/new/codex";
  act(draw);
  expect(document.activeElement).toBe(path);
  expect(path.value).toBe("/new/codex");
  expect(host.detect).not.toHaveBeenCalled();
  expect(load).not.toHaveBeenCalled();
  act(() => root.querySelector<HTMLButtonElement>(".miao-agent-heading button")!.click());
  expect(host.detect).toHaveBeenCalledTimes(4);
  expect(host.detect).not.toHaveBeenCalledWith("agy");
  act(() => render(null, root));
  root.remove();
});

it("selects a settings model with arrows and Enter, and ignores Escape while composing", async () => {
  const prefs = structuredClone(DEFAULT_SETTINGS);
  const catalog = async () => ({
    models: Array.from({ length: 12 }, (_, i) => ({ id: "bulk/model-" + i, name: "Model " + i, provider: "bulk", efforts: [] as string[] })),
    defaultEfforts: [] as string[]
  });
  const runtime = new RuntimeSelection({ pi: catalog }, { agent: "pi", model: "", thinking: "" }, vi.fn(), prefs.defaults);
  await runtime.load(false, "pi");
  const root = document.body.appendChild(document.createElement("div"));
  const draw = () => render(<SettingsPage host={{ ...host }} />, root);
  const host: SettingsAgentsHost = {
    issueEnvironment: "Miao 0.1.4 · Obsidian 1.16.2 · macOS",
    fullAccess: true, setFullAccess: vi.fn(),
    runtime, preferences: prefs, enabledCount: 5,
    availability: { pi: { status: "unknown" }, claude: { status: "unknown" }, codex: { status: "unknown" },
      agy: { status: "unknown" }, opencode: { status: "unknown" } },
    change: draw, detect: vi.fn(), setDefault: vi.fn((agent: AgentKind, patch: { model?: string; thinking?: string }) => {
      prefs.defaults[agent] = { model: patch.model ?? prefs.defaults[agent]?.model ?? "", thinking: prefs.defaults[agent]?.thinking ?? "" };
      draw();
    }), setShowAuthors: vi.fn(), setPath: vi.fn(), setEnabled: vi.fn(),
    setExpanded: (agent, open) => { host.expanded = open ? agent : undefined; draw(); }
  };
  act(draw);
  act(() => root.querySelector<HTMLButtonElement>(".miao-agent-toggle")!.click());
  act(() => root.querySelector<HTMLButtonElement>(".miao-settings-select")!.click());
  const panel = document.querySelector<HTMLElement>(".miao-settings-model-panel")!;
  const search = panel.querySelector<HTMLInputElement>(".miao-model-search")!;
  expect(search).toBeTruthy();
  expect(root.contains(panel)).toBe(false);
  expect(document.activeElement).toBe(search);
  expect(panel.querySelector('[aria-selected="true"]')?.textContent).toBe("默认");
  const last = panel.querySelectorAll(".miao-model-list button")[12]!;
  const scroll = vi.spyOn(last, "scrollIntoView");
  act(() => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })); });
  expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
  const query = (value: string) => act(() => {
    search.value = value;
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const enter = (isComposing = false) => act(() => {
    search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing }));
  });
  query("does-not-match");
  enter();
  expect(host.setDefault).not.toHaveBeenCalled();
  expect(panel.querySelector(".miao-model-list button")).toBeNull();
  expect(document.activeElement).toBe(search);
  query("Model 3");
  expect(panel.querySelector('[aria-selected="true"]')?.textContent).toContain("Model 3");
  expect(panel.querySelector(".miao-model-list")?.textContent).not.toContain("默认");
  enter(true);
  expect(host.setDefault).not.toHaveBeenCalled();
  enter();
  expect(host.setDefault).toHaveBeenCalledWith("pi", { model: "bulk/model-3" });
  expect(document.querySelector(".miao-settings-model-panel")).toBeNull();
  act(() => root.querySelector<HTMLButtonElement>(".miao-settings-select")!.click());
  act(() => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, isComposing: true }));
  });
  expect(document.querySelector(".miao-settings-model-panel")).toBeTruthy();
  act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(document.querySelector(".miao-settings-model-panel")).toBeNull();
  expect(document.activeElement).toBe(root.querySelector(".miao-settings-select"));
  act(() => root.querySelector<HTMLButtonElement>(".miao-settings-select")!.click());
  act(() => { root.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); });
  expect(document.querySelector(".miao-settings-model-panel")).toBeNull();
  act(() => render(null, root));
  root.remove();
});

it("keeps a single vault-level full access switch at the bottom of the page", () => {
  const prefs = structuredClone(DEFAULT_SETTINGS);
  let granted = true;
  const root = document.body.appendChild(document.createElement("div"));
  const draw = () => render(<SettingsPage host={{ ...host }} />, root);
  const host: SettingsAgentsHost = {
    issueEnvironment: "Miao 0.1.4 · Obsidian 1.16.2 · macOS",
    runtime: new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn()),
    preferences: prefs, enabledCount: 5,
    fullAccess: granted,
    setFullAccess: on => { granted = on; host.fullAccess = on; draw(); },
    availability: { pi: { status: "unknown" }, claude: { status: "unknown" }, codex: { status: "unknown" },
      agy: { status: "unknown" }, opencode: { status: "unknown" } },
    change: vi.fn(), detect: vi.fn(), setDefault: vi.fn(), setShowAuthors: vi.fn(), setPath: vi.fn(), setEnabled: vi.fn(),
    setExpanded: (agent, open) => { host.expanded = open ? agent : undefined; draw(); }
  };
  act(draw);
  const switches = root.querySelectorAll<HTMLElement>('[aria-label="完全访问权限"]');
  expect(switches).toHaveLength(1);
  expect(root.querySelector(".miao-agent-row-body [aria-label*='完全访问权限']")).toBeNull();
  expect(switches[0]!.getAttribute("aria-checked")).toBe("true");
  act(() => switches[0]!.click());
  expect(granted).toBe(false);
  expect(root.querySelector('[aria-label="完全访问权限"]')?.getAttribute("aria-checked")).toBe("false");
  expect(root.textContent).toContain("数据与隐私说明");
  expect(root.textContent).not.toContain("旧版未记录关闭状态");
  expect(root.querySelector(".miao-setting-group")).toBeNull();
  expect(host.change).not.toHaveBeenCalled();
  act(() => render(null, root));
  root.remove();
});

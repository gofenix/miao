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
  prefs.enabled.agy = false;
  const load = vi.fn(async () => ({ models: [], defaultEfforts: [] }));
  const runtime = new RuntimeSelection(Object.fromEntries(AGENT_ORDER.map(a => [a, load])),
    { agent: "pi", model: "", thinking: "" }, vi.fn(), prefs.defaults, { enabled: AGENT_ORDER.filter(a => a !== "agy") });
  const root = document.body.appendChild(document.createElement("div"));
  const draw = () => render(<SettingsPage host={{ ...host }} />, root);
  const host: SettingsAgentsHost = {
    fullAccess: () => true, setFullAccess: vi.fn(),
    runtime, preferences: prefs, enabledCount: 4,
    availability: { pi: { status: "unknown" }, claude: { status: "unknown" }, codex: { status: "ready", version: "codex-cli 0.179.0", binary: "/test/codex" },
      agy: { status: "disabled" }, opencode: { status: "unknown" } },
    change: draw, detect: vi.fn(), setDefault: vi.fn(), setShowAuthors: vi.fn(), setPath: vi.fn(), setEnabled: vi.fn(),
    setExpanded: (agent, open) => { host.expanded = open ? agent : undefined; draw(); }
  };
  act(draw);
  const rows = root.querySelectorAll<HTMLButtonElement>(".miao-agent-toggle");
  expect(rows.length).toBe(5);
  expect(rows[2]!.querySelector(".miao-check-state")?.textContent).toBe("v0.179.0");
  expect(root.querySelector(".miao-agent-row-body")).toBeNull();
  act(() => rows[0]!.click());
  act(() => rows[2]!.click());
  expect(root.querySelectorAll(".miao-agent-row-body").length).toBe(1);
  const path = root.querySelector<HTMLInputElement>(".miao-settings-path input")!;
  expect(path.value).toBe("/test/codex");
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
    fullAccess: () => true, setFullAccess: vi.fn(),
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
  const panel = root.querySelector<HTMLElement>(".miao-settings-model-panel")!;
  const search = panel.querySelector<HTMLInputElement>(".miao-model-search")!;
  expect(search).toBeTruthy();
  act(() => {
    search.value = "Model 3";
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => { panel.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })); });
  expect(panel.querySelector('[aria-selected="true"]')?.textContent).toContain("Model 3");
  act(() => { panel.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  expect(host.setDefault).toHaveBeenCalledWith("pi", { model: "bulk/model-3" });
  expect(root.querySelector(".miao-settings-model-panel")).toBeNull();
  act(() => root.querySelector<HTMLButtonElement>(".miao-settings-select")!.click());
  act(() => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, isComposing: true }));
  });
  expect(root.querySelector(".miao-settings-model-panel")).toBeTruthy();
  act(() => render(null, root));
  root.remove();
});

it("places one independent permission switch in each expanded engine and removes the global grant", () => {
  const prefs = structuredClone(DEFAULT_SETTINGS);
  const off = new Set<AgentKind>();
  const root = document.body.appendChild(document.createElement("div"));
  const draw = () => render(<SettingsPage host={{ ...host }} />, root);
  const host: SettingsAgentsHost = {
    runtime: new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn()),
    preferences: prefs, enabledCount: 5,
    fullAccess: agent => !off.has(agent),
    setFullAccess: (agent, on) => { if (on) off.delete(agent); else off.add(agent); draw(); },
    availability: { pi: { status: "unknown" }, claude: { status: "unknown" }, codex: { status: "unknown" },
      agy: { status: "unknown" }, opencode: { status: "unknown" } },
    change: vi.fn(), detect: vi.fn(), setDefault: vi.fn(), setShowAuthors: vi.fn(), setPath: vi.fn(), setEnabled: vi.fn(),
    setExpanded: (agent, open) => { host.expanded = open ? agent : undefined; draw(); }
  };
  act(draw);
  expect(root.querySelector(".miao-permissions [role=switch]")).toBeNull();
  const rows = root.querySelectorAll<HTMLButtonElement>(".miao-agent-toggle");
  for (const [i, agent] of AGENT_ORDER.entries()) {
    act(() => rows[i]!.click());
    const toggle = root.querySelector<HTMLElement>(".miao-agent-row-body [role=switch]")!;
    const hint = root.querySelector(".miao-agent-row-body .setting-item-description")!;
    const original = hint.textContent;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    act(() => toggle.click());
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(hint.textContent).not.toEqual(original);
    expect(off.has(agent)).toBe(true);
  }
  expect(off.size).toBe(5);
  expect(host.change).not.toHaveBeenCalled();
  act(() => render(null, root));
  root.remove();
});

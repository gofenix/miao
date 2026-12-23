/** @vitest-environment happy-dom */
import { render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { SettingsPage, type SettingsAgentsHost } from "../src/ui/settingsAgents";
import { DEFAULT_SETTINGS } from "../src/settingsModel";
import { AGENT_ORDER, RuntimeSelection } from "../src/runtime/runtimeSelection";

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

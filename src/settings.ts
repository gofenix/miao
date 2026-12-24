import { App, Notice, PluginSettingTab, type Plugin } from "obsidian";
import { render } from "preact";
import { h } from "preact";
import type { FoundRuntime } from "./runtime/runtimeDiscovery";
import {
  AGENT_DISPLAY, type AgentKind, type RuntimeSelection
} from "./runtime/runtimeSelection";
import { SettingsPage, type AgentAvailability, type SettingsAgentsHost } from "./ui/settingsAgents";
import { errorText } from "./core/types";
import {
  enabledAgents, firstEnabled, syncSettingMirrors, type Settings
} from "./settingsModel";

export * from "./settingsModel";

export type SettingsTabHost = {
  fullAccess: (agent: AgentKind) => boolean;
  setFullAccess: (agent: AgentKind, enabled: boolean) => Promise<void>;
  preferences: Settings;
  runtime: RuntimeSelection;
  change: () => void;
  setShowAuthors: (value: boolean) => void;
  detect: (agent: AgentKind) => Promise<FoundRuntime>;
  availability: () => Record<AgentKind, AgentAvailability>;
  setAvailability: (agent: AgentKind, state: AgentAvailability) => void;
};

export class MiaoSettingsTab extends PluginSettingTab {
  private hostEl?: HTMLElement;
  private disposed = false;
  private expanded?: AgentKind;
  private checks = new Map<AgentKind, symbol>();
  constructor(app: App, plugin: Plugin, private readonly host: SettingsTabHost) {
    super(app, plugin);
  }
  override hide(): void {
    this.disposed = true;
    this.expanded = undefined;
    for (const agent of this.checks.keys()) this.host.setAvailability(agent, { status: "unknown" });
    this.checks.clear();
    if (this.hostEl) {
      render(null, this.hostEl);
      this.hostEl = undefined;
    }
  }
  override display(): void {
    this.hide();
    this.disposed = false;
    this.containerEl.empty();
    this.hostEl = this.containerEl.createDiv({ cls: "miao-settings" });
    this.mountAgents();
  }

  private mountAgents(): void {
    if (!this.hostEl || this.disposed) return;
    const prefs = this.host.preferences;
    const api: SettingsAgentsHost = {
      fullAccess: this.host.fullAccess,
      setFullAccess: (agent, enabled) => {
        void this.host.setFullAccess(agent, enabled).then(() => this.mountAgents()).catch(error => new Notice(errorText(error)));
      },
      preferences: prefs,
      runtime: this.host.runtime,
      availability: this.host.availability(),
      enabledCount: enabledAgents(prefs.enabled).length,
      expanded: this.expanded,
      setExpanded: (agent, open) => {
        this.expanded = open ? agent : undefined;
        this.mountAgents();
      },
      change: () => {
        syncSettingMirrors(prefs);
        this.host.change();
        this.mountAgents();
      },
      setShowAuthors: value => { this.host.setShowAuthors(value); this.mountAgents(); },
      setEnabled: (agent, on) => {
        const list = enabledAgents(prefs.enabled);
        if (!on && list.length <= 1) {
          new Notice("需至少启用一个 Agent。");
          return;
        }
        this.checks.delete(agent);
        prefs.enabled[agent] = on;
        if (!on) {
          if (prefs.agent === agent) {
            prefs.agent = firstEnabled(prefs.enabled);
            const def = prefs.defaults[prefs.agent];
            this.host.runtime.adopt({ agent: prefs.agent, model: def?.model ?? "", thinking: def?.thinking ?? "" });
            new Notice("已将默认 Agent 切换为 " + AGENT_DISPLAY[prefs.agent] + "。");
          }
          for (const key of ["chat", "comment", "slash"] as const) {
            if (prefs.entryAgents[key] === agent) prefs.entryAgents[key] = "inherit";
          }
          this.host.setAvailability(agent, { status: "disabled" });
        } else if (this.host.availability()[agent].status === "disabled") {
          this.host.setAvailability(agent, { status: "unknown" });
        }
        syncSettingMirrors(prefs);
        this.host.change();
        this.mountAgents();
      },
      setPath: (agent, path) => {
        const key = `${agent}Path` as const;
        if (prefs[key] === path.trim()) return;
        this.checks.delete(agent);
        prefs[key] = path.trim();
        this.host.setAvailability(agent, { status: "unknown" });
        this.host.change();
        this.mountAgents();
      },
      detect: async agent => {
        if (!prefs.enabled[agent] || this.checks.has(agent)) return;
        const token = Symbol();
        this.checks.set(agent, token);
        this.host.setAvailability(agent, { status: "checking" });
        this.mountAgents();
        try {
          const found = await this.host.detect(agent);
          if (this.checks.get(agent) !== token) return;
          this.host.setAvailability(agent, { status: "ready", version: found.version, binary: found.binary });
        } catch (failure) {
          if (this.checks.get(agent) !== token) return;
          this.host.setAvailability(agent, { status: "unavailable", detail: errorText(failure) });
        }
        this.checks.delete(agent);
        this.mountAgents();
      },
      setDefault: (agent, patch) => {
        this.host.runtime.setDefault(agent, patch);
        // Active engine defaults are persisted by RuntimeSelection.setDefault.
        if (agent !== this.host.runtime.value.agent) {
          this.host.change();
        }
        this.mountAgents();
      }
    };
    render(h(SettingsPage, { host: api }), this.hostEl);
  }
}

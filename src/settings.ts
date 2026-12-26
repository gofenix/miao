import { tr } from "./i18n";
import { apiVersion, App, Notice, Platform, PluginSettingTab, type Plugin } from "obsidian";
import { render } from "preact";
import { h } from "preact";
import type { FoundRuntime } from "./runtime/runtimeDiscovery";
import {
  AGENT_DISPLAY, type AgentKind, type RuntimeSelection
} from "./runtime/runtimeSelection";
import { SettingsPage, type AgentAvailability, type SettingsAgentsHost } from "./ui/settingsAgents";
import { errorText } from "./core/types";
import {
  classifyDetect, enabledAgents, firstEnabled, syncSettingMirrors, type Settings
} from "./settingsModel";

export * from "./settingsModel";

export type SettingsTabHost = {
  fullAccess: () => boolean;
  setFullAccess: (enabled: boolean) => Promise<void>;
  preferences: Settings;
  runtime: RuntimeSelection;
  change: () => void;
  setShowAuthors: (value: boolean) => void;
  detect: (agent: AgentKind) => Promise<FoundRuntime>;
  availability: () => Record<AgentKind, AgentAvailability>;
  setAvailability: (agent: AgentKind, state: AgentAvailability) => void;
};

export class MiaoSettingsTab extends PluginSettingTab {
  private readonly issueEnvironment: string;
  private hostEl?: HTMLElement;
  private disposed = false;
  private expanded?: AgentKind;
  private checks = new Map<AgentKind, symbol>();
  private probed = false;
  constructor(app: App, plugin: Plugin, private readonly host: SettingsTabHost) {
    super(app, plugin);
    const os = Platform.isMacOS ? "macOS" : Platform.isWin ? "Windows" : Platform.isLinux ? "Linux" : "Other";
    this.issueEnvironment = `Miao ${plugin.manifest.version} · Obsidian ${apiVersion} · ${os}`;
  }
  override hide(): void {
    this.disposed = true;
    this.expanded = undefined;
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
    this.probeEnabled();
  }

  private probeEnabled(): void {
    if (this.probed) return;
    this.probed = true;
    const prefs = this.host.preferences;
    for (const agent of enabledAgents(prefs.enabled)) {
      const status = this.host.availability()[agent].status;
      if (status === "unknown") void this.detectQuiet(agent);
    }
  }

  private async detectQuiet(agent: AgentKind): Promise<void> {
    const prefs = this.host.preferences;
    if (!prefs.enabled[agent] || this.checks.has(agent)) return;
    const token = Symbol();
    this.checks.set(agent, token);
    this.host.setAvailability(agent, { status: "checking" });
    if (!this.disposed) this.mountAgents();
    try {
      const found = await this.host.detect(agent);
      if (this.checks.get(agent) !== token) return;
      this.host.setAvailability(agent, { status: "ready", version: found.version, binary: found.binary });
    } catch (failure) {
      if (this.checks.get(agent) !== token) return;
      this.host.setAvailability(agent, classifyDetect(prefs[`${agent}Path`], failure));
    }
    this.checks.delete(agent);
    if (!this.disposed) this.mountAgents();
  }

  private mountAgents(): void {
    if (!this.hostEl || this.disposed) return;
    const prefs = this.host.preferences;
    const api: SettingsAgentsHost = {
      issueEnvironment: this.issueEnvironment,
      fullAccess: this.host.fullAccess(),
      setFullAccess: enabled => {
        void this.host.setFullAccess(enabled).then(() => this.mountAgents()).catch(error =>
          new Notice(tr("无法保存权限设置：", "Could not save permissions: ") + errorText(error)));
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
          new Notice(tr("需至少启用一个 Agent。", "Keep at least one agent enabled."));
          return;
        }
        this.checks.delete(agent);
        prefs.enabled[agent] = on;
        if (!on) {
          if (prefs.agent === agent) {
            prefs.agent = firstEnabled(prefs.enabled);
            const def = prefs.defaults[prefs.agent];
            this.host.runtime.adopt({ agent: prefs.agent, model: def?.model ?? "", thinking: def?.thinking ?? "" });
            new Notice(tr(`已将默认 Agent 切换为 ${AGENT_DISPLAY[prefs.agent]}。`, `Default agent changed to ${AGENT_DISPLAY[prefs.agent]}.`));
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
        await this.detectQuiet(agent);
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

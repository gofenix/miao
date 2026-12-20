import { App, Notice, PluginSettingTab, Setting, type Plugin } from "obsidian";
import { render } from "preact";
import { h } from "preact";
import type { FoundRuntime } from "./runtime/runtimeDiscovery";
import {
  AGENT_DISPLAY, isAgentKind, type AgentKind, type RuntimeSelection
} from "./runtime/runtimeSelection";
import { SettingsAgentsPanel, type AgentAvailability, type SettingsAgentsHost } from "./ui/settingsAgents";
import { errorText } from "./core/types";
import {
  enabledAgents, entrySummary, firstEnabled, syncSettingMirrors, type Settings
} from "./settingsModel";

export * from "./settingsModel";

export type SettingsTabHost = {
  preferences: Settings;
  runtime: RuntimeSelection;
  change: () => void;
  setShowAuthors: (value: boolean) => void;
  detect: (agent: AgentKind) => Promise<FoundRuntime>;
  invalidate: (agent: AgentKind) => void;
  availability: () => Record<AgentKind, AgentAvailability>;
  setAvailability: (agent: AgentKind, state: AgentAvailability) => void;
};

export class MiaoSettingsTab extends PluginSettingTab {
  private hostEl?: HTMLElement;
  private disposed = false;
  /** Survives Preact remounts after detect / enable toggles. */
  private expanded: Partial<Record<AgentKind, boolean>> = {};
  constructor(app: App, plugin: Plugin, private readonly host: SettingsTabHost) {
    super(app, plugin);
  }
  override hide(): void {
    this.disposed = true;
    this.expanded = {};
    if (this.hostEl) {
      render(null, this.hostEl);
      this.hostEl = undefined;
    }
  }
  override display(): void {
    this.disposed = false;
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("miao-settings");
    const prefs = this.host.preferences;

    new Setting(containerEl).setName("默认 Agent").setHeading();
    new Setting(containerEl)
      .setName("全局默认")
      .setDesc(entrySummary(prefs, "inherit") + " · 未单独指定时使用此 Agent")
      .addDropdown(dropdown => {
        for (const agent of enabledAgents(prefs.enabled)) {
          dropdown.addOption(agent, AGENT_DISPLAY[agent]);
        }
        dropdown.setValue(prefs.agent);
        dropdown.onChange(value => {
          if (!isAgentKind(value)) return;
          if (!prefs.enabled[value]) return;
          prefs.agent = value;
          const def = prefs.defaults[value];
          this.host.runtime.adopt({ agent: value, model: def?.model ?? "", thinking: def?.thinking ?? "" });
          syncSettingMirrors(prefs);
          this.host.change();
          this.display();
        });
      });

    new Setting(containerEl).setName("使用场景").setHeading();
    this.entryRow(containerEl, "对话", "悬浮窗与右侧停靠栏", "chat", false);
    this.entryRow(containerEl, "评论", "新建评论时的发送方式", "comment", true);
    this.entryRow(containerEl, "AI 写作", "Slash 菜单与命令面板", "slash", false);
    containerEl.createEl("p", {
      cls: "miao-settings-note setting-item-description",
      text: "这些设置适用于新对话、新评论和新的 AI 写作任务。在聊天、评论或 /AI 中主动改选引擎、模型或思考强度后，会按引擎记住并用于之后的新建。打开历史记录只恢复该会话自己的选择。使用 @Agent 只会更改当前消息的接收方。"
    });

    new Setting(containerEl).setName("Agent 管理").setHeading();
    this.hostEl = containerEl.createDiv({ cls: "miao-settings-agents" });
    this.mountAgents();

    new Setting(containerEl).setName("界面与安全").setHeading();
    new Setting(containerEl).setName("完全访问权限（Full Access）")
      .setDesc("Agent 可执行终端命令、访问笔记库外的文件及已授权服务。请仅在可信笔记库中使用。");
    new Setting(containerEl).setName("默认对话窗口").setDesc("下次启动 Obsidian 时生效。").addDropdown(dropdown =>
      dropdown.addOption("expanded", "悬浮窗").addOption("docked", "右侧停靠栏").setValue(prefs.defaultShape)
        .onChange(value => {
          prefs.defaultShape = value === "docked" ? "docked" : "expanded";
          this.host.change();
        }));
    new Setting(containerEl).setName("在段落前显示作者")
      .setDesc("仅显示已知的最后修改者。此开关只控制显示，不会在正文中添加署名。")
      .addToggle(toggle => toggle.setValue(prefs.showAuthors).onChange(this.host.setShowAuthors));
    new Setting(containerEl).setName("评论栏自动收起宽度").setDesc("编辑器宽度低于此值时，评论栏将默认收起。")
      .addSlider(slider => slider.setLimits(640, 1600, 20).setValue(prefs.floatingThreshold).setDynamicTooltip()
        .onChange(value => {
          prefs.floatingThreshold = value;
          this.host.change();
        }));
  }

  private entryRow(containerEl: HTMLElement, name: string, desc: string, key: "chat" | "comment" | "slash", personal: boolean): void {
    const prefs = this.host.preferences;
    const current = prefs.entryAgents[key];
    const summary = entrySummary(prefs, personal ? current : current === "personal" ? "inherit" : current);
    new Setting(containerEl).setName(name).setDesc(desc + " · " + summary).addDropdown(dropdown => {
      dropdown.addOption("inherit", "跟随全局默认（" + AGENT_DISPLAY[prefs.agent] + "）");
      for (const agent of enabledAgents(prefs.enabled)) {
        dropdown.addOption(agent, AGENT_DISPLAY[agent]);
      }
      if (personal) dropdown.addOption("personal", "仅保存评论");
      dropdown.setValue(current);
      dropdown.onChange(value => {
        if (key === "comment" && value === "personal") {
          prefs.entryAgents.comment = "personal";
        } else if (value === "inherit" || isAgentKind(value)) {
          if (value !== "inherit" && !prefs.enabled[value]) return;
          if (key === "comment") prefs.entryAgents.comment = value;
          else if (key === "chat") prefs.entryAgents.chat = value;
          else prefs.entryAgents.slash = value;
        } else return;
        syncSettingMirrors(prefs);
        this.host.change();
        this.display();
      });
    });
  }

  private mountAgents(): void {
    if (!this.hostEl || this.disposed) return;
    const prefs = this.host.preferences;
    const api: SettingsAgentsHost = {
      preferences: prefs,
      runtime: this.host.runtime,
      availability: this.host.availability(),
      enabledCount: enabledAgents(prefs.enabled).length,
      expanded: this.expanded,
      setExpanded: (agent, open) => {
        this.expanded[agent] = open;
        this.mountAgents();
      },
      change: () => {
        syncSettingMirrors(prefs);
        this.host.change();
        this.mountAgents();
      },
      redrawEntries: () => this.display(),
      setEnabled: (agent, on) => {
        const list = enabledAgents(prefs.enabled);
        if (!on && list.length <= 1) {
          new Notice("需至少启用一个 Agent。");
          return;
        }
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
        this.host.runtime.setEnabledAgents(enabledAgents(prefs.enabled));
        syncSettingMirrors(prefs);
        this.host.change();
        this.display();
      },
      setPath: (agent, path) => {
        const key = `${agent}Path` as const;
        prefs[key] = path.trim();
        this.host.invalidate(agent);
        this.host.setAvailability(agent, { status: "unknown" });
        this.host.change();
      },
      detect: async agent => {
        this.host.setAvailability(agent, { status: "checking" });
        this.mountAgents();
        try {
          const found = await this.host.detect(agent);
          if (this.disposed) return;
          this.host.setAvailability(agent, { status: "ready", version: found.version, binary: found.binary });
        } catch (failure) {
          if (this.disposed) return;
          this.host.setAvailability(agent, { status: "unavailable", detail: errorText(failure) });
        }
        this.mountAgents();
      },
      setDefault: (agent, patch) => {
        this.host.runtime.setDefault(agent, patch);
        prefs.defaults[agent] = {
          model: patch.model ?? prefs.defaults[agent]?.model ?? "",
          thinking: patch.thinking ?? prefs.defaults[agent]?.thinking ?? ""
        };
        syncSettingMirrors(prefs);
        this.host.change();
        this.mountAgents();
      }
    };
    render(h(SettingsAgentsPanel, { host: api }), this.hostEl);
  }
}

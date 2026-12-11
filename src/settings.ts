import { App, PluginSettingTab, Setting, type Plugin } from "obsidian";
import type { FoundRuntime } from "./runtime/runtimeDiscovery";
import { errorText } from "./core/types";
export type Settings = {
  piPath: string; model: string; thinking: string; restrictTools: boolean; defaultShape: "expanded" | "docked"; floatingThreshold: number;
};
export const DEFAULT_SETTINGS: Settings = {
  piPath: "", model: "", thinking: "", restrictTools: false, defaultShape: "expanded", floatingThreshold: 960
};
export function normalizeSettings(data: unknown): Settings {
  if (!data || typeof data !== "object") return { ...DEFAULT_SETTINGS };
  const settings = data as Partial<Settings>;
  return {
    piPath: typeof settings.piPath === "string" ? settings.piPath : "",
    model: typeof settings.model === "string" ? settings.model : "",
    thinking: typeof settings.thinking === "string" ? settings.thinking : "",
    restrictTools: settings.restrictTools === true,
    defaultShape: settings.defaultShape === "docked" ? "docked" : "expanded",
    floatingThreshold: typeof settings.floatingThreshold === "number" && Number.isFinite(settings.floatingThreshold)
      ? Math.max(640, Math.min(1600, settings.floatingThreshold)) : 960
  };
}
export class MiaoSettingsTab extends PluginSettingTab {
  constructor(app: App, plugin: Plugin, private readonly current: Settings,
    private readonly change: () => void, private readonly detect: () => Promise<FoundRuntime>) {
    super(app, plugin);
  }
  override display(): void {
    const { containerEl, current } = this;
    containerEl.empty();
    new Setting(containerEl).setName("Pi CLI").setDesc("留空时搜索 PATH 和常见的 Node 安装目录。")
      .addText(text => text.setPlaceholder("/opt/homebrew/bin/pi").setValue(current.piPath).onChange(value => {
        current.piPath = value.trim(); this.change();
      }));
    const status = new Setting(containerEl).setName("检测 CLI").setDesc("读取 Pi 的路径与版本，不调用模型。");
    status.addButton(button => button.setButtonText("检测 CLI").onClick(async () => {
      button.setDisabled(true);
      status.setDesc("检测中…");
      try {
        const found = await this.detect();
        status.setDesc(found.binary + " · " + found.version);
      } catch (failure) { status.setDesc(errorText(failure)); }
      finally { button.setDisabled(false); }
    }));
    new Setting(containerEl).setName("模型").setDesc("留空使用 Pi 的模型配置。").addText(text =>
      text.setPlaceholder("provider/model").setValue(current.model).onChange(value => { current.model = value.trim(); this.change(); }));
    new Setting(containerEl).setName("Thinking Effort").setDesc("模型需要支持所选档位。").addDropdown(dropdown => {
      dropdown.addOption("", "Pi 默认");
      for (const effort of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) dropdown.addOption(effort, effort);
      dropdown.setValue(current.thinking).onChange(value => { current.thinking = value; this.change(); });
    });
    new Setting(containerEl).setName("限制 Pi 工具").setDesc("仅保留 read / edit / write / grep / find / ls，禁用 MCP。这不是操作系统沙箱。")
      .addToggle(toggle => toggle.setValue(current.restrictTools).onChange(value => { current.restrictTools = value; this.change(); }));
    new Setting(containerEl).setName("默认对话形态").setDesc("下次打开 Obsidian 时使用。").addDropdown(dropdown =>
      dropdown.addOption("expanded", "悬浮窗").addOption("docked", "右侧停靠栏").setValue(current.defaultShape)
        .onChange(value => { current.defaultShape = value === "docked" ? "docked" : "expanded"; this.change(); }));
    new Setting(containerEl).setName("浮动评论宽度阈值").setDesc("低于这个编辑器宽度时，在行侧显示徽标。")
      .addSlider(slider => slider.setLimits(640, 1600, 20).setValue(current.floatingThreshold).setDynamicTooltip()
        .onChange(value => { current.floatingThreshold = value; this.change(); }));
  }
}

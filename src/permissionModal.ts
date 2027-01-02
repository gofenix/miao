import { Modal, type App } from "obsidian";
import { tr } from "./i18n";
import type { PermissionAsk } from "./runtime/acpAdapter";

export function askPermission(app: App, ask: PermissionAsk): Promise<boolean> {
  return new Promise(resolve => {
    const modal = new PermissionModal(app, ask, resolve);
    modal.open();
  });
}

class PermissionModal extends Modal {
  private settled = false;
  constructor(app: App, private readonly ask: PermissionAsk, private readonly finish: (ok: boolean) => void) {
    super(app);
  }
  override onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("miao-permission-modal");
    contentEl.createEl("h2", { text: tr(this.ask.agent + " 想做一件事", this.ask.agent + " requests permission") });
    contentEl.createEl("p", { text: this.ask.title, cls: "miao-permission-title" });
    contentEl.createEl("p", { text: this.ask.summary, cls: "miao-permission-summary" });
    const details = contentEl.createEl("details", { cls: "miao-permission-raw" });
    details.createEl("summary", { text: tr("查看原始参数", "View raw parameters") });
    details.createEl("pre", { text: this.ask.raw });
    const actions = contentEl.createDiv({ cls: "miao-permission-actions" });
    const deny = actions.createEl("button", { text: tr("拒绝", "Deny") });
    const allow = actions.createEl("button", { text: tr("允许这一次", "Allow once"), cls: "mod-cta" });
    deny.addEventListener("click", () => this.closeWith(false));
    allow.addEventListener("click", () => this.closeWith(true));
  }
  override onClose(): void {
    this.contentEl.empty();
    this.closeWith(false);
  }
  private closeWith(ok: boolean): void {
    if (this.settled) return;
    this.settled = true;
    this.finish(ok);
    this.close();
  }
}

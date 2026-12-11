import { ItemView, Modal, type App, type WorkspaceLeaf } from "obsidian";
import { render } from "preact";
import { CommentsPanel, type CommentUI } from "./ui/comments";
import { ChatView, type ChatProps } from "./ui/chat";
import { FloatingChat, type FloatingGeometry } from "./ui/floatingChat";
import { DiffReview } from "./ui/diffReview";
import type { CommentThread } from "./core/types";
export const CHAT_VIEW = "miao-vault-chat";
export const COMMENT_VIEW = "miao-note-comments";
export function mountFloatingChat(host: HTMLElement, props: ChatProps, geometry: FloatingGeometry): void {
  render(<FloatingChat {...props} geometry={geometry} />, host);
}
export function unmount(host: HTMLElement): void { render(null, host); }
export class VaultChatView extends ItemView {
  constructor(leaf: WorkspaceLeaf, private readonly props: () => ChatProps, private readonly closed: () => void) { super(leaf); }
  override getViewType(): string { return CHAT_VIEW; }
  override getDisplayText(): string { return "Vault Agent"; }
  override getIcon(): string { return "messages-square"; }
  override async onOpen(): Promise<void> { this.contentEl.classList.add("miao-docked-view"); this.refresh(); }
  override async onClose(): Promise<void> { unmount(this.contentEl); this.closed(); }
  refresh(): void { render(<ChatView {...this.props()} shape="docked" />, this.contentEl); }
}
export class CommentSidebarView extends ItemView {
  constructor(leaf: WorkspaceLeaf, private readonly props: () => CommentUI) { super(leaf); }
  override getViewType(): string { return COMMENT_VIEW; }
  override getDisplayText(): string { return "笔记评论"; }
  override getIcon(): string { return "message-square"; }
  override async onOpen(): Promise<void> { this.contentEl.classList.add("miao-docked-view"); this.refresh(); }
  override async onClose(): Promise<void> { unmount(this.contentEl); }
  refresh(): void { render(<CommentsPanel ui={this.props()} />, this.contentEl); }
}
export class DiffReviewModal extends Modal {
  constructor(app: App, private readonly thread: CommentThread, private readonly source: string,
    private readonly action: (choice: "apply" | "overwrite" | "keep") => Promise<void>, private readonly report: (error: unknown) => void) { super(app); }
  override onOpen(): void {
    this.modalEl.classList.add("miao-diff-modal");
    render(<DiffReview thread={this.thread} source={this.source} close={() => this.close()} showClose={false}
      action={choice => void this.action(choice).then(() => this.close(), this.report)}
      copy={value => void this.contentEl.ownerDocument.defaultView?.navigator.clipboard.writeText(value).catch(this.report)} />, this.contentEl);
  }
  override onClose(): void { unmount(this.contentEl); }
}

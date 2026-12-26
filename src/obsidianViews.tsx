import { tr } from "./i18n";
import { MIAO_ICON } from "./ui/miao";
import { ItemView, type WorkspaceLeaf } from "obsidian";
import { render } from "preact";
import { CommentsPanel, type CommentUI } from "./ui/comments";
import { ChatView, type ChatProps } from "./ui/chat";
import { FloatingChat, type FloatingGeometry } from "./ui/floatingChat";
export const CHAT_VIEW = "miao-vault-chat";
export const COMMENT_VIEW = "miao-note-comments";
export function mountFloatingChat(host: HTMLElement, props: ChatProps, geometry: FloatingGeometry, onGeometryChange: () => void): void {
  render(<FloatingChat {...props} geometry={geometry} onGeometryChange={onGeometryChange} />, host);
}
export function unmount(host: HTMLElement): void { render(null, host); }
export class VaultChatView extends ItemView {
  constructor(leaf: WorkspaceLeaf, private readonly props: () => ChatProps, private readonly closed: () => void) { super(leaf); }
  override getViewType(): string { return CHAT_VIEW; }
  override getDisplayText(): string { return tr("Miao · 对话", "Miao · Chat"); }
  override getIcon(): string { return MIAO_ICON; }
  override async onOpen(): Promise<void> { this.contentEl.classList.add("miao-docked-view"); this.refresh(); }
  override async onClose(): Promise<void> { unmount(this.contentEl); this.closed(); }
  refresh(): void { render(<ChatView {...this.props()} shape="docked" />, this.contentEl); }
}
export class CommentSidebarView extends ItemView {
  constructor(leaf: WorkspaceLeaf, private readonly props: () => CommentUI) { super(leaf); }
  override getViewType(): string { return COMMENT_VIEW; }
  override getDisplayText(): string { return tr("历史评论", "Comment history"); }
  override getIcon(): string { return "message-square"; }
  override async onOpen(): Promise<void> { this.contentEl.classList.add("miao-docked-view"); this.refresh(); }
  override async onClose(): Promise<void> { unmount(this.contentEl); }
  refresh(): void { render(<CommentsPanel ui={this.props()} />, this.contentEl); }
}

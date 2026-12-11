import {
  editorInfoField, FileSystemAdapter, MarkdownView, Notice, Plugin, TFile, normalizePath, type Editor, type TAbstractFile
} from "obsidian";
import { commentEditorExtension } from "./editor/floatingCommentLayer";
import { Comments } from "./core/comments";
import { PluginStorage, Serial } from "./core/storage";
import { ChatStore } from "./core/chatStore";
import { CommentStore } from "./core/commentStore";
import { VaultChat } from "./core/vaultChatRunner";
import { docAgentRunner } from "./core/docAgentRunner";
import { makeAnchor } from "./core/anchorEngine";
import { errorText, type FileChange, type NoteContext, type Shape } from "./core/types";
import { PiAdapter } from "./runtime/piAdapter";
import { RuntimeDiscovery, type FoundRuntime } from "./runtime/runtimeDiscovery";
import type { TurnRequest } from "./runtime/runTurn";
import type { RuntimeObserver } from "./runtime/types";
import { MiaoSettingsTab, normalizeSettings } from "./settings";
import { COMMENT_VIEW, CHAT_VIEW, CommentSidebarView, DiffReviewModal, VaultChatView, mountFloatingChat, unmount } from "./obsidianViews";
import { Draft, type PiState, type UIActions } from "./ui/shared";
import type { ChatProps } from "./ui/chat";
import type { CommentUI } from "./ui/comments";
import type { FloatingGeometry } from "./ui/floatingChat";
export default class MiaoObsidian extends Plugin {
  private preferences = normalizeSettings(undefined);
  private readonly saves = new Serial();
  private readonly discovery = new RuntimeDiscovery();
  private readonly runtime = new PiAdapter();
  private storage!: PluginStorage;
  private adapter!: FileSystemAdapter;
  private chat!: VaultChat;
  private comments!: Comments;
  private readonly dockerDraft = new Draft();
  private readonly commentDrafts = new Map<string, { draft: Draft; path?: string }>();
  private selectionDraftKey?: string;
  private readonly geometry: FloatingGeometry = {};
  private shape: Shape = "expanded";
  private lastFloating: Exclude<Shape, "docked"> = "expanded";
  private float?: HTMLElement;
  private lastFile?: TFile;
  private piState: PiState = "checking";
  private detail?: string;
  private disposed = false;
  private detection = 0;
  private detectedPath?: string;
  private dockRequest?: Promise<void>;
  private sidebarRequest?: Promise<void>;
  private readonly modals = new Set<DiffReviewModal>();
  private readonly report = (error: unknown) => { if (!this.disposed) new Notice("MiaoObsidian · " + errorText(error), 7500); };
  private readonly actions: UIActions = {
    attach: file => this.storage.attach(file),
    remove: path => this.storage.removeAttachment(path),
    report: this.report
  };
  override async onload(): Promise<void> {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) throw new Error("MiaoObsidian requires a desktop vault.");
    this.adapter = adapter;
    this.preferences = normalizeSettings(await this.loadData());
    this.shape = this.preferences.defaultShape;
    this.storage = new PluginStorage(adapter, normalizePath(this.app.vault.configDir + "/plugins/" + this.manifest.id));
    await this.storage.init();
    this.chat = new VaultChat(new ChatStore(this.storage), (request, observer) => this.execute(this.adapter.getBasePath(), request, observer),
      this.actions.remove, this.report);
    this.comments = new Comments(new CommentStore(this.storage), {
      read: path => this.readNote(path),
      replace: (path, expected, edit) => {
        const editor = this.findEditor(path);
        if (!editor || editor.getValue() !== expected) return false;
        editor.replaceRange(edit.text, editor.offsetToPos(edit.from), editor.offsetToPos(edit.to), "miao-apply-proposal");
        this.comments.contentsEdited();
        return true;
      }
    }, docAgentRunner((cwd, request, observer) => this.execute(cwd, request, observer), path => this.attachmentPath(path)),
    this.actions.remove, this.report);
    this.register(this.comments.subscribe(() => {
      const key = this.comments.draft?.key;
      if (this.selectionDraftKey && this.selectionDraftKey !== key) this.dropCommentDraft(this.selectionDraftKey);
      this.selectionDraftKey = key;
    }));
    this.registerView(CHAT_VIEW, leaf => new VaultChatView(leaf, this.chatProps, () => {
      if (!this.disposed && this.shape === "docked") { this.shape = "minimized"; this.refresh(); }
    }));
    this.registerView(COMMENT_VIEW, leaf => new CommentSidebarView(leaf, this.commentProps));
    this.registerEditorExtension(commentEditorExtension({
      ui: this.commentProps,
      path: view => view.state.field(editorInfoField, false)?.file?.path,
      wideThreshold: () => this.preferences.floatingThreshold,
      showSidebar: () => this.showComments()
    }));
    this.addSettingTab(new MiaoSettingsTab(this.app, this, this.preferences, this.settingsChanged, () => this.detect(true)));
    this.addRibbonIcon("messages-square", "Vault Agent", () => this.toggleChat());
    this.addCommand({ id: "toggle-vault-chat", name: "打开或最小化 Vault Agent", callback: () => this.toggleChat() });
    this.addCommand({ id: "toggle-chat-dock", name: "切换悬浮窗 / 右侧停靠", callback: () => {
      void this.setShape(this.shape === "docked" ? this.lastFloating : "docked").catch(this.report);
    } });
    this.addCommand({ id: "new-vault-chat", name: "新建 Vault Agent 会话", callback: () => {
      this.chat.newChat(); void this.setShape(this.shape === "docked" ? "docked" : "expanded").catch(this.report);
    } });
    this.addCommand({ id: "show-note-comments", name: "打开当前笔记评论", callback: () => this.showComments() });
    this.addCommand({ id: "comment-on-selection", name: "评论当前选区", editorCallback: editor => this.commentOnSelection(editor, false) });
    this.addCommand({ id: "ask-pi-on-selection", name: "问 Pi · 当前选区", editorCallback: editor => this.commentOnSelection(editor, true) });
    const workspace = this.app.workspace, vault = this.app.vault;
    this.registerEvent(workspace.on("file-open", file => this.syncFile(file ?? workspace.getActiveFile())));
    this.registerEvent(workspace.on("active-leaf-change", leaf => {
      if (leaf?.view instanceof MarkdownView && leaf.view.file) this.syncFile(leaf.view.file);
    }));
    this.registerEvent(workspace.on("editor-change", (_editor, info) => {
      if (info.file?.path === this.comments.path) this.comments.contentsEdited();
    }));
    this.registerEvent(vault.on("create", file => this.track(file, "create")));
    this.registerEvent(vault.on("modify", file => { this.track(file, "modify"); if (file.path === this.comments.path) this.comments.contentsEdited(); }));
    this.registerEvent(vault.on("rename", (file, oldPath) => {
      this.track(file, "rename", oldPath);
      for (const draft of this.commentDrafts.values()) {
        if (draft.path === oldPath || draft.path?.startsWith(oldPath + "/")) draft.path = file.path + draft.path.slice(oldPath.length);
      }
      void this.comments.rename(oldPath, file.path).catch(this.report);
    }));
    this.registerEvent(vault.on("delete", file => {
      this.track(file, "delete");
      if (this.lastFile === file) this.lastFile = undefined;
      for (const [key, entry] of this.commentDrafts) {
        if (entry.path === file.path || entry.path?.startsWith(file.path + "/")) this.dropCommentDraft(key);
      }
      void this.comments.delete(file.path).catch(this.report);
    }));
    workspace.onLayoutReady(() => {
      if (this.disposed) return;
      this.float = workspace.containerEl.createDiv({ cls: "miao-float-host" });
      this.syncFile(workspace.getActiveFile());
      if (workspace.getLeavesOfType(CHAT_VIEW).length) this.shape = "docked";
      if (this.shape === "docked") void this.setShape("docked").catch(this.report);
      else this.refresh();
    });
    void this.chat.init().catch(this.report);
    void this.detect().catch(() => {});
  }
  override onunload(): void {
    this.disposed = true;
    this.chat?.dispose();
    this.comments?.dispose();
    this.runtime.stopAll();
    this.discovery.dispose();
    for (const modal of this.modals) modal.close();
    if (this.float) { unmount(this.float); this.float.remove(); }
    for (const type of [CHAT_VIEW, COMMENT_VIEW]) this.app.workspace.detachLeavesOfType(type);
    this.dockerDraft.dispose(this.actions);
    for (const key of this.commentDrafts.keys()) this.dropCommentDraft(key);
  }
  private settingsChanged = () => {
    const data = { ...this.preferences };
    void this.saves.run(() => this.saveData(data)).catch(this.report);
    if (this.detectedPath !== this.preferences.piPath) void this.detect().catch(() => {});
    this.comments.contentsEdited();
  };
  private async detect(refresh = false): Promise<FoundRuntime> {
    const token = ++this.detection;
    this.detectedPath = this.preferences.piPath;
    this.piState = "checking"; this.refresh();
    try {
      const found = await this.discovery.detect(this.preferences.piPath, refresh);
      if (token === this.detection) { this.piState = "ready"; this.detail = undefined; this.refresh(); }
      return found;
    } catch (error) {
      if (token === this.detection) { this.piState = "unavailable"; this.detail = errorText(error); this.refresh(); }
      throw error;
    }
  }
  private async execute(cwd: string, request: TurnRequest, observer: RuntimeObserver): Promise<void> {
    if (this.disposed || request.signal.aborted) throw new DOMException("已停止", "AbortError");
    const found = await this.discovery.detect(this.preferences.piPath);
    if (this.disposed || request.signal.aborted) throw new DOMException("已停止", "AbortError");
    const images = request.images.map(image => image.startsWith("attachments/") ? this.attachmentPath(image) : image);
    await this.runtime.run({ ...request, ...found, cwd, images, model: this.preferences.model, thinking: this.preferences.thinking,
      restrictTools: this.preferences.restrictTools, sessionDir: this.adapter.getFullPath(this.storage.path("pi-sessions")) }, observer);
  }
  private attachmentPath(relative: string): string {
    if (!/^attachments\/[0-9a-f-]+\.(png|jpg|webp|gif)$/i.test(relative)) throw new Error("图片附件路径无效。");
    return this.adapter.getFullPath(this.storage.path(relative));
  }
  private track(file: TAbstractFile, kind: FileChange["kind"], oldPath?: string): void {
    if (!(file instanceof TFile) || file.path.startsWith(this.app.vault.configDir + "/")) return;
    this.chat.fileChanged({ kind, path: file.path, oldPath });
  }
  private syncFile(file: TFile | null): void {
    this.lastFile = file?.extension === "md" ? file : undefined;
    void this.comments.open(this.lastFile?.path).catch(this.report);
    this.refresh();
  }
  private findEditor(path: string): Editor | undefined {
    const workspace = this.app.workspace;
    const current = workspace.getActiveViewOfType(MarkdownView) ?? workspace.getMostRecentLeaf()?.view;
    if (current instanceof MarkdownView && current.file?.path === path && current.getMode() === "source") return current.editor;
    for (const leaf of workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (view instanceof MarkdownView && view.file?.path === path && view.getMode() === "source") return view.editor;
    }
  }
  private async readNote(path: string): Promise<string> {
    const editor = this.findEditor(path);
    if (editor) return editor.getValue();
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) throw new Error("笔记不再存在。");
    return this.app.vault.cachedRead(file);
  }
  private noteContext = (): NoteContext | undefined => {
    const note = this.lastFile;
    if (!note) return;
    const cache = this.app.metadataCache.getFileCache(note);
    const frontmatter = cache?.frontmatter;
    let frontmatterText: string | undefined;
    try { frontmatterText = frontmatter ? JSON.stringify(frontmatter, (key, value) => key === "position" ? undefined : value).slice(0, 4000) : undefined; }
    catch { /* invalid or circular metadata */ }
    return { path: note.path, title: note.basename, metadata: {
      frontmatter: frontmatterText,
      tags: cache?.tags?.slice(0, 40).map(item => item.tag),
      links: cache?.links?.slice(0, 40).map(item => item.link)
    } };
  };
  private chatProps = (): ChatProps => ({
    chat: this.chat, shape: this.shape, setShape: shape => void this.setShape(shape).catch(this.report),
    draft: this.dockerDraft, currentNote: this.noteContext, actions: this.actions,
    openFile: path => void this.app.workspace.openLinkText(path, this.lastFile?.path ?? "").catch(this.report),
    piState: this.piState, detail: this.detail
  });
  private dropCommentDraft(key: string): void {
    this.commentDrafts.get(key)?.draft.dispose(this.actions);
    this.commentDrafts.delete(key);
  }
  private commentProps = (): CommentUI => ({
    comments: this.comments, piState: this.piState, actions: this.actions,
    draftFor: (key, initial) => {
      let entry = this.commentDrafts.get(key);
      if (!entry) { entry = { draft: new Draft(initial), path: this.comments.path }; this.commentDrafts.set(key, entry); }
      return entry.draft;
    },
    review: (thread, source) => {
      const proposal = thread.proposal;
      if (!proposal) return;
      const expectedPath = this.comments.path;
      const modal = new DiffReviewModal(this.app, { ...thread }, source, choice => {
        if (expectedPath !== this.comments.path) return Promise.reject(new Error("已切换笔记，请重新打开 Diff。"));
        return this.comments.disposition(thread.id, choice, source, proposal);
      }, this.report);
      this.modals.add(modal);
      const originalClose = modal.onClose.bind(modal);
      modal.onClose = () => { this.modals.delete(modal); originalClose(); };
      modal.open();
    }
  });
  private refresh(): void {
    if (this.disposed || !this.chat) return;
    if (this.float) mountFloatingChat(this.float, this.chatProps(), this.geometry);
    for (const leaf of this.app.workspace.getLeavesOfType(CHAT_VIEW)) {
      if (leaf.view instanceof VaultChatView) leaf.view.refresh();
    }
    for (const leaf of this.app.workspace.getLeavesOfType(COMMENT_VIEW)) {
      if (leaf.view instanceof CommentSidebarView) leaf.view.refresh();
    }
    this.comments.contentsEdited();
  }
  private async setShape(shape: Shape): Promise<void> {
    if (this.disposed) return;
    const workspace = this.app.workspace;
    if (shape === "docked") {
      if (this.shape !== "docked") this.lastFloating = this.shape;
      this.shape = "docked"; this.refresh();
      this.dockRequest ??= (async () => {
        const leaf = workspace.getLeavesOfType(CHAT_VIEW)[0] ?? workspace.getRightLeaf(false);
        if (!leaf) throw new Error("无法打开右侧停靠栏。");
        if (leaf.getViewState().type !== CHAT_VIEW) await leaf.setViewState({ type: CHAT_VIEW, active: true });
        if (this.disposed || this.shape !== "docked") leaf.detach();
        else await workspace.revealLeaf(leaf);
      })().catch(error => {
        if (this.shape === "docked") { this.shape = this.lastFloating; this.refresh(); }
        throw error;
      }).finally(() => { this.dockRequest = undefined; });
      await this.dockRequest;
    } else {
      this.shape = shape;
      this.lastFloating = shape;
      workspace.detachLeavesOfType(CHAT_VIEW);
      this.refresh();
    }
  }
  private toggleChat(): void {
    void this.setShape(this.shape === "expanded" || this.shape === "docked" ? "minimized" : "expanded").catch(this.report);
  }
  private showComments(): void {
    if (this.sidebarRequest || this.disposed) return;
    const workspace = this.app.workspace;
    this.sidebarRequest = (async () => {
      const leaf = workspace.getLeavesOfType(COMMENT_VIEW)[0] ?? workspace.getRightLeaf(workspace.getLeavesOfType(CHAT_VIEW).length > 0);
      if (!leaf) throw new Error("无法打开评论侧栏。");
      if (leaf.getViewState().type !== COMMENT_VIEW) await leaf.setViewState({ type: COMMENT_VIEW, active: true });
      if (this.disposed) leaf.detach(); else await workspace.revealLeaf(leaf);
    })().catch(this.report).finally(() => { this.sidebarRequest = undefined; });
  }
  private commentOnSelection(editor: Editor, ask: boolean): void {
    const anchor = makeAnchor(editor.getValue(), { from: editor.posToOffset(editor.getCursor("from")), to: editor.posToOffset(editor.getCursor("to")) });
    if (!anchor) { new Notice("请先选中一段笔记正文。"); return; }
    this.comments.startDraft(anchor, ask);
    this.showComments();
  }
}

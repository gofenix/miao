import path from "node:path";
import { realpath } from "node:fs/promises";
import {
  Component, MarkdownRenderer, editorInfoField, FileSystemAdapter, MarkdownView, Notice, Plugin, TFile, normalizePath, setIcon, type Editor, type TAbstractFile
} from "obsidian";
import { commentEditorExtension, revealEditorComment } from "./editor/floatingCommentLayer";
import type { CommentBridge } from "./editor/commentRail";
import { ReadingCommentLayer } from "./editor/readingCommentLayer";
import { Comments } from "./core/comments";
import { PluginStorage, Serial } from "./core/storage";
import { ChatStore } from "./core/chatStore";
import { CommentStore } from "./core/commentStore";
import { VaultChat } from "./core/vaultChatRunner";
import { docAgentRunner } from "./core/docAgentRunner";
import { renameMarkdownTitle, updateMarkdownNote } from "./editor/noteWrite";
import type { VaultUndoAccess } from "./core/vaultUndo";
import { makeAnchor } from "./core/anchorEngine";
import { errorText, type FileChange, type NoteContext, type Shape } from "./core/types";
import { PiAdapter } from "./runtime/piAdapter";
import { PiRuntimeCatalog } from "./runtime/runtimeCatalog";
import { RuntimeSelection, type AgentKind } from "./runtime/runtimeSelection";
import { RuntimeDiscovery, type FoundRuntime } from "./runtime/runtimeDiscovery";
import type { TurnRequest } from "./runtime/runTurn";
import type { RuntimeConnection, RuntimeObserver } from "./runtime/types";
import { MiaoSettingsTab, normalizeSettings } from "./settings";
import { COMMENT_VIEW, CHAT_VIEW, CommentSidebarView, VaultChatView, mountFloatingChat, unmount } from "./obsidianViews";
import { Draft, type PiState, type UIActions } from "./ui/shared";
import type { ChatProps } from "./ui/chat";
import type { CommentUI } from "./ui/comments";
import type { FloatingGeometry } from "./ui/floatingChat";
export default class MiaoObsidian extends Plugin {
  private preferences = normalizeSettings(undefined);
  private readonly saves = new Serial();
  private readonly discovery = new RuntimeDiscovery();
  private readonly piCatalog = new PiRuntimeCatalog();
  private readonly runtimes: Partial<Record<AgentKind, { adapter: RuntimeConnection; find: () => Promise<FoundRuntime>; catalog: (refresh: boolean) => ReturnType<PiRuntimeCatalog["load"]> }>> = {
    pi: {
      adapter: new PiAdapter(),
      find: () => this.discovery.detect(this.preferences.piPath),
      catalog: async refresh => {
        const found = await this.discovery.detect(this.preferences.piPath);
        return this.piCatalog.load(found.binary, { env: found.env, refresh });
      }
    }
  };
  private runtimeSelection!: RuntimeSelection;
  private storage!: PluginStorage;
  private adapter!: FileSystemAdapter;
  private chat!: VaultChat;
  private comments!: Comments;
  private readonly dockerDraft = new Draft();
  private readonly commentDrafts = new Map<string, { draft: Draft; path?: string }>();
  private readonly commentActionByView = new WeakMap<MarkdownView, HTMLElement>();
  private readonly commentActions = new Set<HTMLElement>();
  private selectionDraftKey?: string;
  private readonly geometry: FloatingGeometry = {};
  private shape: Shape = "expanded";
  private lastFloating: Exclude<Shape, "docked"> = "expanded";
  private float?: HTMLElement;
  private reading?: ReadingCommentLayer;
  private lastCommentView?: MarkdownView;
  private lastFile?: TFile;
  private readonly titleMoves = new Map<TFile, { from: string; migration?: Promise<void> }>();
  private piState: PiState = "checking";
  private detail?: string;
  private disposed = false;
  private detection = 0;
  private detectedPath?: string;
  private dockRequest?: Promise<void>;
  private sidebarRequest?: Promise<void>;
  private readonly report = (error: unknown) => { if (!this.disposed) new Notice("MiaoObsidian · " + errorText(error), 7500); };
  private readonly actions: UIActions = {
    attach: file => this.storage.attach(file),
    remove: path => this.storage.removeAttachment(path),
    preview: relative => this.adapter.getResourcePath(this.storage.path(relative)),
    markdown: (text, el, sourcePath) => {
      const component = new Component();
      component.load();
      let mounted = true;
      void MarkdownRenderer.render(this.app, text, el, sourcePath, component).catch(() => {
        if (mounted) el.textContent = text;
      });
      const open = (event: MouseEvent) => {
        const target = (event.target as Element).closest?.("a.internal-link");
        const href = target?.getAttribute("data-href");
        if (!href) return;
        event.preventDefault();
        event.stopPropagation();
        void this.app.workspace.openLinkText(href, sourcePath, event.metaKey || event.ctrlKey).catch(this.report);
      };
      el.addEventListener("click", open);
      return () => { mounted = false; el.removeEventListener("click", open); component.unload(); };
    },
    openLink: (link, source) => void this.app.workspace.openLinkText(link, source).catch(this.report),
    report: this.report
  };
  override async onload(): Promise<void> {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) throw new Error("MiaoObsidian requires a desktop vault.");
    this.adapter = adapter;
    this.preferences = normalizeSettings(await this.loadData());
    this.shape = this.preferences.defaultShape;
    this.runtimeSelection = new RuntimeSelection(Object.fromEntries(
      Object.entries(this.runtimes).map(([kind, runtime]) => [kind, runtime.catalog])
    ), this.preferences, choice => { Object.assign(this.preferences, choice); this.settingsChanged(); });
    this.storage = new PluginStorage(adapter, normalizePath(this.app.vault.configDir + "/plugins/" + this.manifest.id));
    await this.storage.init();
    this.chat = new VaultChat(new ChatStore(this.storage), (request, observer) => this.execute(this.adapter.getBasePath(), request, observer),
      this.actions.remove, this.report, this.vaultUndoAccess());
    this.comments = new Comments(new CommentStore(this.storage), {
      read: path => this.readNote(path),
      update: (path, transform) => this.updateNote(path, transform),
      readTitle: async path => this.markdownFile(path).basename,
      renameTitle: (path, before, after) => this.renameTitle(path, before, after)
    }, docAgentRunner((cwd, request, observer) => this.execute(cwd, request, observer), path => this.attachmentPath(path)),
    this.actions.remove, this.report);
    this.register(this.comments.subscribe(() => {
      const key = this.comments.draft?.key;
      if (this.selectionDraftKey && this.selectionDraftKey !== key) this.dropCommentDraft(this.selectionDraftKey);
      this.selectionDraftKey = key;
      this.syncCommentViews();
    }));
    this.registerView(CHAT_VIEW, leaf => new VaultChatView(leaf, this.chatProps, () => {
      if (!this.disposed && this.shape === "docked") { this.shape = "minimized"; this.refresh(); }
    }));
    this.registerView(COMMENT_VIEW, leaf => new CommentSidebarView(leaf, this.commentProps));
    this.registerEditorExtension(commentEditorExtension({ ...this.commentBridge,
      path: view => view.state.field(editorInfoField, false)?.file?.path }));
    this.addSettingTab(new MiaoSettingsTab(this.app, this, this.preferences, this.settingsChanged, () => this.detect(true)));
    this.addRibbonIcon("messages-square", "Vault Agent", () => this.toggleChat());
    this.addRibbonIcon("message-square", "历史评论", () => this.showComments());
    this.addCommand({ id: "toggle-vault-chat", name: "打开或最小化 Vault Agent", callback: () => this.toggleChat() });
    this.addCommand({ id: "toggle-chat-dock", name: "切换悬浮窗 / 右侧停靠", callback: () => {
      void this.setShape(this.shape === "docked" ? this.lastFloating : "docked").catch(this.report);
    } });
    this.addCommand({ id: "new-vault-chat", name: "新建 Vault Agent 会话", callback: () => {
      this.chat.newChat(); void this.setShape(this.shape === "docked" ? "docked" : "expanded").catch(this.report);
    } });
    this.addCommand({ id: "show-note-comments", name: "查看当前笔记的历史评论", callback: () => this.showComments() });
    this.addCommand({ id: "comment-on-selection", name: "评论当前选区", editorCallback: (editor, view) => this.commentOnSelection(editor, view instanceof MarkdownView ? view : undefined) });
    const workspace = this.app.workspace, vault = this.app.vault;
    this.registerEvent(workspace.on("file-open", file => this.syncFile(file ?? workspace.getActiveFile())));
    this.registerEvent(workspace.on("active-leaf-change", leaf => {
      if (leaf?.view instanceof MarkdownView && leaf.view.file) this.syncFile(leaf.view.file);
      else this.syncCommentViews();
    }));
    this.registerEvent(workspace.on("layout-change", this.syncCommentViews));
    this.registerEvent(workspace.on("editor-change", (_editor, info) => {
      if (info.file?.path === this.comments.path) this.comments.contentsEdited();
    }));
    this.registerEvent(vault.on("create", file => this.track(file, "create")));
    this.registerEvent(vault.on("modify", file => { this.track(file, "modify"); if (file.path === this.comments.path) this.comments.contentsEdited(); }));
    this.registerEvent(vault.on("rename", (file, oldPath) => {
      this.track(file, "rename", oldPath);
      const move = file instanceof TFile ? this.titleMoves.get(file) : undefined;
      if (move?.from === oldPath) move.migration ??= this.moveComments(oldPath, file.path);
      else void this.moveComments(oldPath, file.path);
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
    void this.runtimeSelection.load();
  }
  override onunload(): void {
    this.disposed = true;
    for (const action of this.commentActions) action.remove();
    this.commentActions.clear();
    this.reading?.destroy();
    this.reading = undefined;
    this.chat?.dispose();
    this.comments?.dispose();
    for (const runtime of Object.values(this.runtimes)) runtime.adapter.stopAll();
    this.piCatalog.dispose();
    this.discovery.dispose();
    if (this.float) { unmount(this.float); this.float.remove(); }
    for (const type of [CHAT_VIEW, COMMENT_VIEW]) this.app.workspace.detachLeavesOfType(type);
    this.dockerDraft.dispose(this.actions);
    for (const key of this.commentDrafts.keys()) this.dropCommentDraft(key);
  }
  private settingsChanged = () => {
    const data = { ...this.preferences };
    void this.saves.run(() => this.saveData(data)).catch(this.report);
    if (this.detectedPath !== this.preferences.piPath) {
      void this.detect().catch(() => {});
      void this.runtimeSelection.load(true, "pi");
    }
    this.refresh();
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
    const selection = request.runtime ?? this.runtimeSelection.value;
    const runtime = this.runtimes[selection.agent];
    if (!runtime) throw new Error("所选 Harness 尚未注册。");
    const found = await runtime.find();
    if (this.disposed || request.signal.aborted) throw new DOMException("已停止", "AbortError");
    const images = request.images.map(image => image.startsWith("attachments/") ? this.attachmentPath(image) : image);
    await runtime.adapter.run({ ...request, ...found, cwd, images, model: selection.model, thinking: selection.thinking,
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
    if (this.disposed) return;
    this.lastFile = file?.extension === "md" ? file : undefined;
    const move = file && this.titleMoves.get(file);
    // file-open may arrive before vault.rename. The existing state must be
    // moved first, rather than opening a fresh state at the destination.
    if (move && !move.migration && this.comments.path === move.from) {
      this.syncCommentActions();
      return;
    }
    void this.comments.open(this.lastFile?.path).catch(this.report);
    this.refresh();
  }
  private syncCommentViews = (): void => {
    if (this.disposed) return;
    this.syncCommentActions();
    this.syncReading();
  };
  private syncCommentActions(): void {
    const count = this.comments.threads.filter(thread => thread.resolvedAt == null).length;
    const stale = new Set(this.commentActions);
    for (const { view } of this.app.workspace.getLeavesOfType("markdown")) {
      if (!(view instanceof MarkdownView)) continue;
      const actions = view.containerEl.querySelector<HTMLElement>(".view-actions");
      if (!actions) continue;
      let action = this.commentActionByView.get(view);
      if (!action) {
        action = actions.ownerDocument.createElement("button");
        action.setAttribute("type", "button");
        action.className = "clickable-icon view-action miao-note-comments-action";
        setIcon(action, "message-square");
        action.addEventListener("click", () => void this.toggleNoteComments(view).catch(this.report));
        this.commentActionByView.set(view, action);
      }
      if (action.parentElement !== actions) actions.prepend(action);
      this.commentActions.add(action);
      stale.delete(action);

      const activeCount = view.file?.path === this.comments.path ? count : 0;
      const expanded = !!activeCount && this.comments.railExpanded(this.isWide(view));
      const label = activeCount ? `${expanded ? "收起" : "展开"}评论栏（${activeCount} 条进行中）` : "查看历史评论";
      if (action.getAttribute("aria-label") !== label) action.setAttribute("aria-label", label);
      if (activeCount) action.setAttribute("aria-expanded", String(expanded));
      else action.removeAttribute("aria-expanded");
      const badge = action.querySelector(".miao-action-count");
      if (activeCount) {
        const el = badge ?? action.createSpan({ cls: "miao-action-count", attr: { "aria-hidden": "true" } });
        if (el.textContent !== String(activeCount)) el.textContent = String(activeCount);
      } else badge?.remove();
    }
    for (const action of stale) {
      action.remove();
      this.commentActions.delete(action);
    }
  }
  private commentViewport(view: MarkdownView): HTMLElement | null {
    return view.contentEl.querySelector(view.getMode() === "preview" ? ".markdown-preview-view" : ".cm-editor");
  }
  private isWide(view: MarkdownView): boolean {
    return (this.commentViewport(view)?.clientWidth ?? 0) >= this.preferences.floatingThreshold;
  }
  private async toggleNoteComments(view: MarkdownView): Promise<void> {
    const file = view.file;
    this.lastCommentView = view;
    if (file?.path !== this.comments.path) {
      this.syncFile(file);
      await this.comments.open(file?.path);
      if (file?.path !== this.comments.path) return;
    }
    if (!this.comments.threads.some(thread => thread.resolvedAt == null)) { this.showComments(); return; }
    const next = !this.comments.railExpanded(this.isWide(view));
    this.comments.setRailExpanded(next);
    if (next) this.avoidFloatingChat();
  }
  private commentView(): MarkdownView | undefined {
    const workspace = this.app.workspace;
    const matches = (view: unknown): view is MarkdownView => view instanceof MarkdownView &&
      view.contentEl.isConnected && !!this.comments.path && view.file?.path === this.comments.path;
    const active = workspace.getActiveViewOfType(MarkdownView);
    if (matches(active)) this.lastCommentView = active;
    return matches(this.lastCommentView) ? this.lastCommentView : workspace.getLeavesOfType("markdown").map(leaf => leaf.view).find(matches);
  }
  private syncReading(): void {
    const view = this.commentView();
    const preview = view?.getMode() === "preview" ? this.commentViewport(view) : undefined;
    if (!preview?.isConnected || view !== this.reading?.view || preview !== this.reading?.preview) {
      this.reading?.destroy();
      this.reading = preview?.isConnected && view ? new ReadingCommentLayer(view, preview, this.commentBridge) : undefined;
    }
    this.reading?.schedule();
  }
  private revealComment = (id: string): void => {
    const view = this.commentView();
    if (!view) return;
    if (view.getMode() === "preview") {
      this.syncReading();
      this.reading?.jump(id);
    } else {
      const editor = this.commentViewport(view);
      if (editor) revealEditorComment(editor, id);
    }
  };
  private moveComments(from: string, to: string): Promise<void> {
    for (const draft of this.commentDrafts.values()) {
      if (draft.path === from || draft.path?.startsWith(from + "/")) draft.path = to + draft.path.slice(from.length);
    }
    return this.comments.rename(from, to).catch(this.report);
  }
  private markdownFile(path: string): TFile {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension.toLowerCase() !== "md") throw new Error("笔记不再存在。");
    return file;
  }
  private async renameTitle(path: string, before: string, after: string): Promise<string> {
    const file = this.markdownFile(path);
    const move: { from: string; migration?: Promise<void> } = { from: path };
    this.titleMoves.set(file, move);
    try {
      const next = await renameMarkdownTitle(file, path, before, after, async destination => {
        const target = normalizePath(destination);
        const indexed = this.app.vault.getAbstractFileByPath(target);
        if (indexed && indexed !== file) return true;
        if (!await this.adapter.exists(target)) return false;
        // On a case-insensitive volume, the new spelling can refer to the
        // original file. Never treat another existing entry as that alias.
        if (target.toLowerCase() !== path.toLowerCase()) return true;
        const [source, existing] = await Promise.all([realpath(this.adapter.getFullPath(path)), realpath(this.adapter.getFullPath(target))]);
        return source !== existing;
      }, (file, target) => this.app.fileManager.renameFile(file, normalizePath(target)));
      await (move.migration ??= this.moveComments(path, next));
      if (this.lastFile === file) this.refresh();
      return next;
    } finally { this.titleMoves.delete(file); }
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
    return this.app.vault.read(file);
  }
  private async updateNote(path: string, transform: (text: string) => string): Promise<void> {
    await updateMarkdownNote(() => this.findEditor(path), fn => {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) throw new Error("笔记不再存在。");
      return this.app.vault.process(file, current => {
        if (file.path !== path) throw new Error("笔记已移动，请重试。");
        return fn(current);
      });
    }, transform);
    this.comments.contentsEdited();
  }
  private vaultUndoAccess(): VaultUndoAccess {
    const root = this.adapter.getBasePath();
    const canonicalRoot = realpath(root);
    const safe = async (relative: string) => {
      const root = await canonicalRoot;
      const joined = path.resolve(root, relative);
      if (!path.relative(root, joined) || path.relative(root, joined).startsWith(".." + path.sep) || relative.split("/").some(part => part.startsWith(".")) ||
        (await realpath(joined)) !== joined) throw new Error("不可撤销链接文件。");
    };
    return {
      update: async (name, transform) => {
        await safe(name);
        const disk = await this.adapter.read(name);
        await this.updateNote(name, current => {
          if (this.findEditor(name) && current !== disk) throw new Error("编辑器和磁盘版本尚未同步，请保存或刷新后重试。");
          return transform(current);
        });
      },
      resolveTarget: value => {
        const name = path.relative(root, path.resolve(root, value.replace(/^@/, ""))).split(path.sep).join("/");
        return /\.md$/i.test(name) && !name.split("/").some(part => part.startsWith(".")) &&
          !name.startsWith(this.app.vault.configDir + "/") && !path.isAbsolute(name) ? name : undefined;
      },
      snapshot: async () => {
        const files = this.app.vault.getMarkdownFiles();
        const baseline = new Map<string, string | undefined>(files.map(file => [file.path, undefined]));
        let budget = 32 * 1024 * 1024;
        const eligible = files.filter(file => {
          if (file.stat.size > 512 * 1024 || file.stat.size > budget) return false;
          budget -= file.stat.size;
          return true;
        });
        for (let index = 0; index < eligible.length; index += 24) {
          await Promise.all(eligible.slice(index, index + 24).map(async file => {
            const name = file.path;
            try {
              await safe(name);
              const disk = await this.app.vault.read(file);
              if ((!this.findEditor(name) || this.findEditor(name)?.getValue() === disk) && file.path === name) baseline.set(name, disk);
            } catch { /* Unreadable files have no safe rollback baseline. */ }
          }));
        }
        return baseline;
      },
      disk: async name => {
        if (!await this.adapter.exists(name)) return null;
        await safe(name);
        return this.adapter.read(name);
      },
      removeCreated: async (name, expected) => {
        const file = this.app.vault.getAbstractFileByPath(name);
        if (!(file instanceof TFile)) {
          if (await this.adapter.exists(name)) throw new Error("笔记仍在索引中，请重试。");
          return;
        }
        await safe(name);
        if (await this.app.vault.read(file) !== expected || (this.findEditor(name)?.getValue() ?? expected) !== expected || file.path !== name) {
          throw new Error("新建笔记后来又改过，未移入回收站。");
        }
        if (typeof this.app.fileManager.trashFile === "function") {
          if (!await this.app.fileManager.trashFile(file)) throw new Error("未移入回收站。");
        } else await this.app.vault.trash(file, false);
      }
    };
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
    openFile: path => void this.app.workspace.openLinkText(path, "", false).catch(this.report),
    piState: this.piState, detail: this.detail, runtime: this.runtimeSelection
  });
  private dropCommentDraft(key: string): void {
    this.commentDrafts.get(key)?.draft.dispose(this.actions);
    this.commentDrafts.delete(key);
  }
  private commentProps = (): CommentUI => ({
    comments: this.comments, piState: this.piState, actions: this.actions, runtime: this.runtimeSelection,
    sendToAgent: this.preferences.commentToAgent, setSendToAgent: value => { this.preferences.commentToAgent = value; this.settingsChanged(); },
    remove: async id => { await this.comments.remove(id); this.dropCommentDraft(id); },
    reveal: this.revealComment,
    draftFor: (key, initial) => {
      let entry = this.commentDrafts.get(key);
      if (!entry) { entry = { draft: new Draft(initial), path: this.comments.path }; this.commentDrafts.set(key, entry); }
      return entry.draft;
    },
  });
  private refresh(): void {
    if (this.disposed || !this.chat) return;
    if (this.float) mountFloatingChat(this.float, this.chatProps(), this.geometry, () => this.comments.contentsEdited());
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
      const leaf = workspace.getLeavesOfType(COMMENT_VIEW)[0] ?? workspace.getRightLeaf(false);
      if (!leaf) throw new Error("无法打开评论侧栏。");
      if (leaf.getViewState().type !== COMMENT_VIEW) await leaf.setViewState({ type: COMMENT_VIEW, active: true });
      if (this.disposed) leaf.detach(); else await workspace.revealLeaf(leaf);
    })().catch(this.report).finally(() => { this.sidebarRequest = undefined; });
  }
  private avoidFloatingChat(): void {
    if (this.shape === "expanded" || this.shape === "collapsed") void this.setShape("minimized").catch(this.report);
  }
  private readonly commentBridge: CommentBridge = {
    ui: () => this.commentProps(),
    wideThreshold: () => this.preferences.floatingThreshold,
    onWidthChange: () => this.syncCommentActions(),
    showSidebar: () => this.showComments(),
    avoidChat: () => this.avoidFloatingChat(),
    bottomReserve: bounds => {
      if (this.shape === "docked") return 0;
      const float = this.float?.querySelector<HTMLElement>(".miao-float");
      if (!float?.getClientRects().length || float.ownerDocument.defaultView?.getComputedStyle(float).visibility === "hidden") return 0;
      const rect = float.getBoundingClientRect();
      if (rect.width && rect.height && rect.bottom > bounds.top && rect.right > bounds.right - 310 && rect.left < bounds.right) {
        return Math.max(0, Math.ceil(bounds.bottom - rect.top) + 10);
      }
      return 0;
    }
  };
  private commentOnSelection(editor: Editor, view?: MarkdownView): void {
    const anchor = makeAnchor(editor.getValue(), { from: editor.posToOffset(editor.getCursor("from")), to: editor.posToOffset(editor.getCursor("to")) });
    if (!anchor) { new Notice("请先选中一段笔记正文。"); return; }
    if (view) {
      this.lastCommentView = view;
      if (view.file?.path !== this.comments.path) this.syncFile(view.file);
    }
    this.comments.startDraft(anchor);
    this.avoidFloatingChat();
  }
}

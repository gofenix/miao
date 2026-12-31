import { tr, setLanguage } from "./i18n";
import { inlineSelection } from "./editor/inlineSelection";
import { Companion, type Finding, type Signal } from "./core/companion";
import { followUp, noteSnapshot } from "./runtime/followUp";
import { MIAO_ICON, ribbonCat } from "./ui/miao";
import path from "node:path";
import { bundledHelpers } from "./runtime/bundledHelpers";
import { localAccess } from "./runtime/localAccess";
import type { PermissionAsk } from "./runtime/acpAdapter";
import { lstat, realpath } from "node:fs/promises";
import {
  addIcon, getLanguage, removeIcon, Component, MarkdownRenderer, editorInfoField, FileSystemAdapter, MarkdownView, Menu, Modal, Notice, Plugin, TFile, TFolder, Vault, normalizePath, requireApiVersion, setIcon, type Editor, type TAbstractFile
} from "obsidian";
import { commentEditorExtension, nestedEditor, focusEditorDraft, revealEditorComment } from "./editor/floatingCommentLayer";
import type { CommentBridge } from "./editor/commentRail";
import { editLocationFlash, flashEditLine } from "./editor/editLocationFlash";
import { appliedEditExtension, receiptGroups, revealSlash } from "./editor/appliedEditExtension";
import { processLength } from "./editor/inlineProgress";
import { focusInlineCompose, inlineAiEditorExtension } from "./editor/inlineAiExtension";
import { presenceEditorExtension } from "./editor/presenceExtension";
import { ReadingCommentLayer } from "./editor/readingCommentLayer";
import { createAuthorExtension } from "./editor/authorExtension";
import { attachReadingAuthors } from "./editor/authorReading";
import { Authorship } from "./core/authorship";
import { AppliedEditBoard, changedRanges } from "./core/appliedEdits";
import { locateEdit } from "./core/editLocations";
import { Comments } from "./core/comments";
import { commentEditPrompt } from "./core/handoff";
import { InlineAgent } from "./core/inlineAgent";
import { PresenceBoard } from "./core/presence";
import { syncWorkPresence } from "./core/presenceSync";
import { NoteGate } from "./core/noteGate";
import { PluginStorage, Serial } from "./core/storage";
import { canUndoEdit } from "./core/comments";
import { ChatStore } from "./core/chatStore";
import { CommentStore } from "./core/commentStore";
import { readChatNote } from "./core/chatNote";
import { VaultChat } from "./core/vaultChatRunner";
import { docAgentRunner } from "./core/docAgentRunner";
import type { NoteHistory, HistorySource } from "./core/noteHistory";
import { moveFolderHistory, PendingDrafts, vaultHistory } from "./core/noteRecovery";
import { QueueJournal } from "./core/queueStore";
import { AcpRouter } from "./runtime/acpAdapter";
import { bindConversation, prepareHistoryBinding } from "./runtime/historyBinding";
import type { AgentLocation } from "./core/agentLocation";
import type { CommentAction } from "./runtime/turnActions";
import { renameMarkdownTitle, updateMarkdownNote } from "./editor/noteWrite";
import type { VaultUndoAccess } from "./core/vaultUndo";
import { makeAnchor } from "./core/anchorEngine";
import { errorText, type ChatSession, type CommentThread, type Message, type FileChange, type FileUndo, type NoteContext, type Shape } from "./core/types";
import { ClaudeAdapter, claudeCatalog } from "./runtime/claudeAdapter";
import { CodexAdapter } from "./runtime/codexAdapter";
import { PiAdapter } from "./runtime/piAdapter";
import { CliRuntimeCatalog } from "./runtime/runtimeCatalog";
import { CATALOG_CACHE_TTL_MS, localCatalogCache, type CachedCatalogEntry } from "./runtime/catalogCache";
import { AGENT_DISPLAY, AGENT_LABELS, AGENT_ORDER, RuntimeSelection, sessionHasRememberedChoice, type AgentKind, type RuntimeCatalogSnapshot, type RuntimeChoice } from "./runtime/runtimeSelection";
import { ChatRuntimeBinder, choiceEquals, resolveSessionRuntimeChoice } from "./runtime/chatRuntimeBind";
import { RuntimeDiscovery, type FoundRuntime } from "./runtime/runtimeDiscovery";
import type { TurnRequest } from "./runtime/runTurn";
import type { RuntimeConnection, RuntimeObserver } from "./runtime/types";
import {
  classifyDetect, enabledAgents, firstEnabled, MiaoSettingsTab, normalizeSettings, rememberHarnessChoice, resolveEntryAgent,
  seedPreferencesFromHistory, syncSettingMirrors
} from "./settings";
import type { AgentAvailability } from "./ui/settingsAgents";
import { COMMENT_VIEW, CHAT_VIEW, CommentSidebarView, VaultChatView, mountFloatingChat, unmount } from "./obsidianViews";
import { Draft, DraftStore, type UIActions } from "./ui/shared";
import { vaultNoteSource } from "./ui/noteMention";
import type { ChatProps } from "./ui/chat";
import { reopenComment, type CommentUI } from "./ui/comments";
import type { FloatingGeometry } from "./ui/floatingChat";
function askPermission(app: import("obsidian").App, ask: PermissionAsk): Promise<boolean> {
  return new Promise(resolve => {
    const modal = new PermissionModal(app, ask, resolve);
    modal.open();
  });
}

class PermissionModal extends Modal {
  private settled = false;
  constructor(app: import("obsidian").App, private readonly ask: PermissionAsk, private readonly finish: (ok: boolean) => void) {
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

export default class MiaoPlugin extends Plugin {
  private preferences = normalizeSettings(undefined);
  private readonly saves = new Serial();
  private readonly discovery = new RuntimeDiscovery({ ttlMs: 5 * 60_000 });
  private readonly claude = new RuntimeDiscovery({ command: "claude", ttlMs: 5 * 60_000 });
  private readonly codex = new RuntimeDiscovery({ command: "codex", ttlMs: 5 * 60_000 });
  private readonly agy = new RuntimeDiscovery({ command: "agy", ttlMs: 5 * 60_000 });
  private readonly opencode = new RuntimeDiscovery({ command: "opencode", ttlMs: 5 * 60_000 });
  private fullAccess = true;
  private readonly acp = new AcpRouter(
    ask => askPermission(this.app, ask),
    ask => askPermission(this.app, ask)
  );
  private readonly codexAdapter = new CodexAdapter();
  private readonly piCatalog = new CliRuntimeCatalog("pi");
  private readonly agyCatalog = new CliRuntimeCatalog("agy");
  private readonly opencodeCatalog = new CliRuntimeCatalog("opencode");
  private readonly runtimes: Partial<Record<AgentKind, { adapter: RuntimeConnection; find: () => Promise<FoundRuntime>; catalog: (refresh: boolean) => ReturnType<CliRuntimeCatalog["load"]> }>> = {
    pi: {
      adapter: new PiAdapter(),
      find: () => this.discovery.detect(this.preferences.piPath),
      catalog: async refresh => {
        const found = await this.discovery.detect(this.preferences.piPath, refresh);
        return this.piCatalog.load(found.binary, { env: found.env, refresh });
      }
    },
    claude: { adapter: new ClaudeAdapter(), find: () => this.claude.detect(this.preferences.claudePath), catalog: claudeCatalog },
    codex: { adapter: this.codexAdapter, find: () => this.codex.detect(this.preferences.codexPath),
      catalog: async refresh => this.codexAdapter.catalog(await this.codex.detect(this.preferences.codexPath, refresh)) },
    agy: {
      adapter: this.acp.agy,
      find: () => this.agy.detect(this.preferences.agyPath),
      catalog: async refresh => {
        const found = await this.agy.detect(this.preferences.agyPath, refresh);
        return this.agyCatalog.load(found.binary, { env: found.env, refresh });
      }
    },
    opencode: {
      adapter: this.acp.opencode,
      find: () => this.opencode.detect(this.preferences.opencodePath),
      catalog: async refresh => {
        const found = await this.opencode.detect(this.preferences.opencodePath, refresh);
        return this.opencodeCatalog.load(found.binary, { env: found.env, refresh });
      }
    }
  };
  private catalogCache = localCatalogCache();
  private cachedCatalogs: Partial<Record<AgentKind, CachedCatalogEntry>> = {};
  private catalogWarmTimer?: ReturnType<typeof setTimeout>;
  private runtimeSelection!: RuntimeSelection;
  private chatRuntime!: RuntimeSelection;
  private chatRuntimeBinder!: ChatRuntimeBinder;
  private commentRuntime!: RuntimeSelection;
  private readonly availability: Record<AgentKind, AgentAvailability> = {
    pi: { status: "unknown" }, claude: { status: "unknown" }, codex: { status: "unknown" }, agy: { status: "unknown" },
    opencode: { status: "unknown" }
  };
  private storage!: PluginStorage;
  private adapter!: FileSystemAdapter;
  private history!: NoteHistory;
  private authorship!: Authorship;
  private authorEditors!: ReturnType<typeof createAuthorExtension>;
  private readonly authorReaders = new Map<MarkdownView, { path: string; preview: HTMLElement; detach: () => void }>();
  private helpers!: ReturnType<typeof bundledHelpers>;
  private historyRoot = "";
  private chat!: VaultChat;
  private comments!: Comments;
  private inlineDrafts?: PendingDrafts;
  private readonly presence = new PresenceBoard();
  private readonly applied = new AppliedEditBoard();
  private inline!: InlineAgent;
  private drafts?: DraftStore;
  private readonly chatDrafts = new Map<string, Draft>();
  private chatDraft = (id = "") => {
    let draft = this.chatDrafts.get(id);
    if (!draft) this.chatDrafts.set(id, draft = this.drafts?.open("chat:" + id, new Draft()) ?? new Draft());
    return draft;
  };
  private readonly commentDrafts = new Map<string, { draft: Draft; path?: string; stored?: string }>();
  private readonly commentActionByView = new WeakMap<MarkdownView, HTMLElement>();
  private readonly commentActions = new Set<HTMLElement>();
  private readonly geometry: FloatingGeometry = {};
  private companion!: Companion;
  private shape: Shape = "expanded";
  private lastFloating: Exclude<Shape, "docked"> = "expanded";
  private float?: HTMLElement;
  private reading?: ReadingCommentLayer;
  private readonly readings = new Map<MarkdownView, ReadingCommentLayer>();
  private lastCommentView?: MarkdownView;
  private lastFile?: TFile;
  private readonly titleMoves = new Map<TFile, { from: string; migration?: Promise<void> }>();
  private disposed = false;
  private hadSettingsFile = false;
  private pathSnapshot = { piPath: "", claudePath: "", codexPath: "", agyPath: "", opencodePath: "" };
  private dockRequest?: Promise<void>;
  private sidebarRequest?: Promise<void>;
  private readonly report = (error: unknown) => {
    if (this.disposed) return;
    const text = errorText(error);
    console.error("Miao", text);
    const shown = text.length > 220 ? text.slice(0, 219) + "…" : text;
    new Notice("Miao · " + shown, 7500);
  };
  private readonly actions: UIActions = {
    attach: file => this.storage.attach(file),
    duplicate: async file => {
      const ext = /^attachments\/[0-9a-f-]+\.(png|jpg|webp|gif)$/i.exec(file.path)?.[1];
      if (!ext) throw new Error(tr("找不到原图，请重新添加。", "Original image not found. Add it again."));
      const path = "attachments/" + crypto.randomUUID() + "." + ext;
      await this.adapter.copy(this.storage.path(file.path), this.storage.path(path));
      return { path, name: file.name };
    },
    remove: path => this.storage.removeAttachment(path),
    preview: relative => /^attachments\/[0-9a-f-]+\.(png|jpg|webp|gif)$/i.test(relative)
      ? this.adapter.getResourcePath(this.storage.path(relative)) : undefined,
    markdown: (text, el, sourcePath, ready) => {
      const component = new Component();
      component.load();
      let mounted = true;
      void MarkdownRenderer.render(this.app, text, el, sourcePath, component).catch(() => {
        if (mounted) el.textContent = text;
      }).then(() => { if (mounted) ready?.(); });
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
    notes: () => vaultNoteSource(this.app)(),
    report: this.report
  };
  override async onload(): Promise<void> {
    setLanguage(getLanguage());
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) throw new Error(tr("Miao 仅支持桌面端笔记库。", "Miao only supports desktop vaults."));
    const plugins = normalizePath(this.app.vault.configDir + "/plugins");
    if (this.manifest.id === "miao" && await adapter.exists(plugins + "/miao-obsidian/manifest.json")) {
      const message = tr(
        `检测到旧版 Miao。请先停用旧版，然后：1. 备份并改名 ${plugins}/miao-obsidian 为 miao；2. 只覆盖 manifest.json、main.js、styles.css；3. 重新启用 Miao。`,
        `An older version of Miao was found. Disable it first. Back up ${plugins}/miao-obsidian and rename the folder to miao. Replace only manifest.json, main.js and styles.css, then enable Miao again.`
      );
      new Notice(message, 12000);
      throw new Error(message);
    }
    this.helpers = bundledHelpers();
    this.adapter = adapter;
    const access = localAccess(adapter.getBasePath());
    this.storage = new PluginStorage(adapter, plugins + "/" + this.manifest.id);
    const [permissions, stored, , cached] = await Promise.all([
      access.read(), this.loadData(), this.storage.init(), this.catalogCache.read()
    ]);
    this.fullAccess = permissions.fullAccess;
    this.hadSettingsFile = stored != null;
    this.preferences = normalizeSettings(stored);
    const initialCatalogs: Partial<Record<AgentKind, RuntimeCatalogSnapshot>> = {};
    for (const agent of AGENT_ORDER) {
      const entry = cached[agent];
      if (entry && (entry.pathOverride ?? "") === this.preferences[`${agent}Path`].trim()) {
        this.cachedCatalogs[agent] = entry;
        initialCatalogs[agent] = entry.catalog;
      }
    }
    this.pathSnapshot = {
      piPath: this.preferences.piPath,
      claudePath: this.preferences.claudePath,
      codexPath: this.preferences.codexPath,
      agyPath: this.preferences.agyPath,
      opencodePath: this.preferences.opencodePath
    };
    this.shape = this.preferences.defaultShape === "remember"
      ? this.preferences.lastShape
      : this.preferences.defaultShape;
    if (this.shape !== "docked") this.lastFloating = this.shape === "collapsed" ? "collapsed" : this.shape;
    const loaders = Object.fromEntries(
      Object.entries(this.runtimes).map(([kind, runtime]) => [kind, runtime.catalog])
    ) as Partial<Record<AgentKind, (refresh: boolean) => ReturnType<CliRuntimeCatalog["load"]>>>;
    const globalChoice = (): RuntimeChoice => {
      const agent = firstEnabled(this.preferences.enabled, this.preferences.agent);
      const def = this.preferences.defaults[agent];
      return { agent, model: def?.model ?? "", thinking: def?.thinking ?? "" };
    };
    this.runtimeSelection = new RuntimeSelection(loaders, globalChoice(), choice => {
      rememberHarnessChoice(this.preferences, choice);
      this.settingsChanged();
    }, this.preferences.defaults, {
      enabled: enabledAgents(this.preferences.enabled),
      initialCatalogs,
      onCatalogLoaded: (agent, catalog) => {
        const updatedAt = Date.now();
        const pathOverride = this.preferences[`${agent}Path`].trim();
        this.cachedCatalogs[agent] = { catalog, updatedAt, pathOverride };
        void this.catalogCache.write(agent, catalog, pathOverride, updatedAt).catch(() => {});
      },
      onCatalogInvalidated: agent => {
        if (agent) delete this.cachedCatalogs[agent];
        else this.cachedCatalogs = {};
        void this.catalogCache.remove(agent).catch(() => {});
      },
      persistUser: choice => this.persistUserChoice(choice)
    });
    this.chatRuntime = this.runtimeSelection.fork(this.entryChoice("chat"));
    this.chatRuntimeBinder = new ChatRuntimeBinder(
      () => this.chat?.session,
      session => resolveSessionRuntimeChoice(session, {
        enabled: this.preferences.enabled,
        entryChoice: this.entryChoice("chat"),
        choiceFor: agent => this.runtimeSelection.choiceFor(agent)
      }),
      choice => this.chatRuntime.restore(choice),
      () => this.chatRuntime.value
    );
    this.commentRuntime = this.runtimeSelection.fork(this.commentDefaultChoice());
    this.historyRoot = this.adapter.getFullPath(this.storage.path(""));
    this.history = vaultHistory(this.storage);
    this.authorship = new Authorship(this.history, this.storage, this.report);
    // Obsidian local storage is device- and vault-specific. Never import automatic
    // execution permissions from files synced or copied into a vault.
    const draftKey = "miao-obsidian:drafts:1";
    const draftFallback = draftKey + ":" + this.adapter.getBasePath();
    const vaultLocal = requireApiVersion("1.8.7") && typeof this.app.loadLocalStorage === "function" && typeof this.app.saveLocalStorage === "function";
    this.drafts = new DraftStore({
      load: () => vaultLocal ? this.app.loadLocalStorage(draftKey) : JSON.parse(localStorage.getItem(draftFallback) || "null"),
      save: data => {
        if (vaultLocal) this.app.saveLocalStorage(draftKey, data);
        else if (data == null) localStorage.removeItem(draftFallback);
        else localStorage.setItem(draftFallback, JSON.stringify(data));
      }
    }, this.actions, path => this.adapter.exists(this.storage.path(path)));
    const localKey = "miao-obsidian:companion:1";
    const fallbackKey = localKey + ":" + this.adapter.getBasePath();
    let saved;
    try {
      saved = requireApiVersion("1.8.7") && typeof this.app.loadLocalStorage === "function"
        ? this.app.loadLocalStorage(localKey)
        : JSON.parse(localStorage.getItem(fallbackKey) || "null");
      if (saved && (!Array.isArray(saved.watches) || !Array.isArray(saved.findings))) saved = undefined;
    } catch { this.report(tr("无法读取本机的跟进记录。", "Could not load follow-ups on this device.")); }
    this.companion = new Companion({
      save: data => requireApiVersion("1.8.7") && typeof this.app.saveLocalStorage === "function"
        ? this.app.saveLocalStorage(localKey, data)
        : localStorage.setItem(fallbackKey, JSON.stringify(data)),
      stamp: paths => paths.map(p => {
        const f = this.markdownFile(p);
        return [f.stat.ctime, f.stat.mtime, f.stat.size].join("/");
      }).join("|"),
      snapshot: paths => noteSnapshot(this.adapter.getBasePath(), paths),
      run: async (watch, signal, notes) => {
        if (watch.origin?.kind === "comment" && !await this.comments.isOpen(watch.paths[0]!, watch.origin.target)) {
          this.companion.stop(watch);
          return { reply: null };
        }
        signal.throwIfAborted();
        const agent = watch.runtime.agent;
        const runtime = this.runtimes[agent];
        if (!runtime || !this.preferences.enabled[agent]) throw new Error(tr("请先在设置中启用所选 Agent。", "Enable the selected agent in settings first."));
        const found = await runtime.find();
        if (this.disposed || !this.preferences.enabled[agent] || watch.expires <= Date.now()) throw new Error(tr("已停用或到期。", "Disabled or expired."));
        return followUp(this.adapter.getBasePath(), watch, found, signal, notes);
      },
      isVisible: signal => this.isSignalVisible(signal),
      deliver: async (watch, text, valid) => {
        const origin = watch.origin!, path = watch.paths[0]!, agent = watch.runtime.agent;
        if (origin.kind === "chat") return this.chat.followReply(origin.target, agent, path, text, valid);
        const result = await this.comments.leaveAgentComment(path, agent, { text }, origin.target, valid, true);
        return result.messageId;
      },
      report: this.report
    }, saved ?? undefined);
    this.register(this.companion.subscribe(() => {
      this.syncAckListeners();
      if (this.hasActiveContextUnread()) this.scheduleAck(true);
    }));
    this.syncAckListeners();
    // Slash, comments, vault-chat restore and undo share one per-note gate.
    const noteGate = new NoteGate(path => this.app.vault.getAbstractFileByPath(path));
    this.chat = new VaultChat(new ChatStore(this.storage), (request, observer) => this.execute(this.adapter.getBasePath(), request, observer),
      this.actions.remove, this.report, this.vaultUndoAccess(noteGate),
      note => this.bindNoteHistory(note, noteGate),
      info => { void this.recordHistory(info.notePath, info.source ?? "chat", info); });
    const noteAccess = {
      gate: noteGate,
      read: (path: string) => this.readNote(path),
      exists: (path: string) => this.app.vault.getAbstractFileByPath(path) instanceof TFile || adapter.exists(path),
      // Callers hold the gate through both the update and the persistence check.
      update: (path: string, transform: (current: string) => string) => this.updateNote(path, transform),
      readTitle: async (path: string) => this.markdownFile(path).basename,
      renameTitle: (path: string, before: string, after: string) => this.renameTitle(path, before, after),
      // Commit-boundary only — never scan on every keystroke; never overwrite editor with disk.
      confirmPersisted: (path: string, expected: string) => this.confirmNotePersisted(path, expected)
    };
    const runDoc = docAgentRunner(
      (cwd, request, observer) => this.execute(cwd, request, observer),
      path => this.attachmentPath(path),
      { historyTool: this.helpers.historyTool, historyRoot: this.historyRoot, piExtension: this.helpers.piExtension }
    );
    this.comments = new Comments(new CommentStore(this.storage), noteAccess, runDoc,
    this.actions.remove, this.report, key => this.dropCommentDraft(key), key => {
      const draft = this.commentDrafts.get(key)?.draft;
      return !!(draft?.text || draft?.quotes.length || draft?.attachments.length || draft?.pending);
    }, (path, id, reply) => {
      if (this.disposed) return;
      const conflict = reply.editRecord?.status === "conflict";
      const attention = reply.status === "error";
      if (this.inView(`.miao-comment-message[data-miao-message="${CSS.escape(reply.id)}"]`)) return;
      this.companion.add({ kind: "comment", path, target: id, message: reply.id, attention,
        title: (reply.agent ? AGENT_DISPLAY[reply.agent] : "Agent") + " · " +
          (conflict ? tr("正文保留了你的修改", "Your edits were preserved")
            : attention ? tr("评论需处理", "Comment needs attention") : tr("评论有回复", "New reply to comment")) });
    }, (path, thread, reply) => {
      const edit = reply.editRecord;
      if (this.disposed || !edit) return;
      try { this.showCommentEdit(thread.id, reply.id, path, thread, reply); }
      catch (error) { console.warn("Miao: cannot display comment edit", error); }
      if (!reply.agent) return;
      const before = edit.beforeApply ?? edit.base;
      void this.recordHistory(path, "comment", {
        engine: reply.agent, prompt: commentEditPrompt(thread.messages, reply),
        before, after: edit.appliedText ?? before, title: edit.title, location: { target: thread.anchor.target }
      });
    });
    this.comments.onThreadClosed = id => this.companion.forget("comment", id);
    const inlineDrafts = this.inlineDrafts = new PendingDrafts(this.storage);
    this.inline = new InlineAgent(
      noteAccess, runDoc, this.presence, this.report,
      () => this.entryChoice("slash"),
      notice => {
        const before = notice.edit.beforeApply ?? notice.edit.base;
        const after = notice.edit.appliedText ?? before;
        const session = this.inline.sessions.get(notice.sessionId);
        void this.recordHistory(notice.notePath, "slash", {
          engine: session?.messages.at(-1)?.agent ?? session?.runtime.agent ?? "pi",
          prompt: session?.prompt ?? "",
          before, after, title: notice.edit.title,
          location: session ? { from: session.range.from, to: session.range.to, target: "body" } : undefined
        });
        this.showInlineEdit(notice);
      },
      () => this.runtimeSelection.agents,
      agent => this.runtimeSelection.choiceFor(agent),
      inlineDrafts
    );
    await inlineDrafts.load().then(pending => {
      if (this.disposed) return;
      for (const [id, draft] of Object.entries(pending)) this.inline.restorePersisted(id, draft);
    }).catch(this.report);
    await Promise.all([
      this.chat.persistQueue(new QueueJournal(this.storage, "chat", this.report)),
      this.comments.persistQueue(new QueueJournal(this.storage, "comments", this.report))
    ].map(task => task.catch(this.report)));
    if (this.disposed) return;
    // Naturally clear unread comment alerts when threads are revisited or conflicts are resolved.
    this.register(this.comments.subscribe(() => {
      this.reconcileCommentUnread();
      if (this.companion.data.findings.some(f => !f.read && f.kind === "comment" && (!f.path || f.path === this.comments.path))) {
        this.scheduleAck(true);
      }
    }));
    this.register(this.comments.subscribe(() => this.syncCommentViews(false)));
    this.register(this.comments.subscribe(this.syncPresence));
    this.chat.onEditsChanged = (id, reply) => {
      try { this.showChatEdits(id, reply); } catch (error) { this.report(error); }
    };
    this.chat.onFinished = (session, reply) => {
      if (this.disposed || this.inView(`.miao-chat [data-miao-message="${CSS.escape(reply.id)}"]`)) return;
      this.companion.add({ kind: "chat", target: session.id, message: reply.id,
        title: session.title || tr("对话", "Chat"), attention: reply.status === "error" });
    };
    this.inline.onFinished = session => {
      if (this.disposed || !["done","conflict","error"].includes(session.phase)) return;
      const conflict = session.phase === "conflict";
      const attention = session.phase === "error";
      if (this.isSlashVisible(session.id, session.notePath)) return;
      this.companion.add({ kind: "slash", target: session.id, path: session.notePath, attention,
        title: tr("AI 写作", "AI writing") + " · " +
          (conflict ? tr("正文保留了你的修改", "Your edits were preserved")
            : attention ? tr("需处理", "Needs attention")
            : session.editRecord?.status === "applied" ? tr("已写入", "Changes applied") : tr("已回复", "Replied")) });
    };
    this.chat.onDeleted = id => {
      this.companion.forget("chat", id);
      for (const entry of this.applied.list()) if (entry.id.startsWith("chat:" + id + ":")) this.applied.remove(entry.id);
      if (this.drafts) this.drafts.drop("chat:" + id);
      else this.chatDrafts.get(id)?.dispose(this.actions);
      this.chatDrafts.delete(id);
    };
    this.register(this.chat.subscribe(this.syncPresence));
    this.register(this.chat.subscribe(() => {
      this.syncChatRuntime();
      const id = this.chat.session?.id;
      if (id && this.shape !== "minimized" && this.shape !== "collapsed" &&
          this.companion.data.findings.some(f => !f.read && f.kind === "chat" && f.target === id)) {
        this.scheduleAck(true);
      }
    }));
    this.register(this.chatRuntime.subscribe(() => {
      if (this.disposed || this.chatRuntimeBinder.applying) return;
      const session = this.chat.session;
      if (!session || session.id !== this.chatRuntimeBinder.sessionId) return;
      this.chat.rememberRuntime(this.chatRuntime.value);
    }));
    this.register(this.inline.subscribe(this.syncInlineReceipts));
    addIcon(MIAO_ICON, ribbonCat);
    this.register(() => removeIcon(MIAO_ICON));
    this.registerView(CHAT_VIEW, leaf => new VaultChatView(leaf, this.chatProps, () => {
      if (this.disposed || this.shape !== "docked") return;
      this.shape = "minimized";
      this.refresh();
      this.persistShape();
    }));
    this.registerView(COMMENT_VIEW, leaf => new CommentSidebarView(leaf, this.commentProps));
    const editorPath = (view: import("@codemirror/view").EditorView) =>
      nestedEditor(view) ? undefined : view.state.field(editorInfoField, false)?.file?.path;
    this.authorEditors = createAuthorExtension(this.authorship, editorPath, () => this.preferences.showAuthors);
    this.registerEditorExtension(this.authorEditors.extension);
    this.registerEditorExtension(commentEditorExtension({ ...this.commentBridge, path: editorPath }));
    this.registerEditorExtension(presenceEditorExtension({ presence: this.presence, path: editorPath }));
    this.registerEditorExtension(editLocationFlash);
    this.registerEditorExtension(appliedEditExtension({
      applied: this.applied, path: editorPath,
      menu: (event, items) => {
        const menu = new Menu();
        for (const { label, run } of items) menu.addItem(item => item.setTitle(label).onClick(run));
        menu.showAtMouseEvent(event);
      }
    }));
    this.registerEditorExtension(inlineAiEditorExtension({
      inline: this.inline, ui: this.actions, path: editorPath, report: this.report, runtime: this.runtimeSelection
    }));
    this.addSettingTab(new MiaoSettingsTab(this.app, this, {
      fullAccess: () => this.fullAccess,
      setFullAccess: async enabled => {
        this.fullAccess = (await access.set(enabled)).fullAccess;
      },
      preferences: this.preferences,
      runtime: this.runtimeSelection,
      change: this.settingsChanged,
      setShowAuthors: this.setShowAuthors,
      detect: agent => this.detectAgent(agent, true),
      availability: () => this.availability,
      setAvailability: (agent, state) => { this.availability[agent] = state; }
    }));
    this.addRibbonIcon(MIAO_ICON, "Miao", () => this.toggleChat());
    this.registerCoreCommands();
    this.registerEvent(this.app.workspace.on("editor-menu", (menu, editor, view) => {
      if (!(view instanceof MarkdownView) || view.getMode() !== "source" || !view.file) return;
      menu.addItem(item => item.setTitle(tr("AI 写作", "AI writing")).setIcon("sparkles").onClick(() => this.openInlineAi(editor, view)));
      menu.addItem(item => item.setTitle(tr("评论选区", "Comment on selection")).setIcon("message-square").onClick(() => this.commentOnSelection(editor, view)));
    }));
    this.addCommand({
      id: "review-latest-change",
      name: tr("查看最近修改", "Review latest change"),
      icon: "file-diff",
      checkCallback: checking => this.latestReceipt(checking)
    });
    this.addCommand({
      id: "ai-write",
      name: tr("AI 写作", "AI writing"),
      icon: "sparkles",
      editorCheckCallback: (checking, editor, ctx) => {
        const view = ctx instanceof MarkdownView ? ctx : this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view || view.getMode() !== "source" || !view.file) return false;
        if (checking) return true;
        this.openInlineAi(editor, view);
        return true;
      }
    });
    this.registerObsidianProtocolHandler("miao-comment", params => { void this.openCommentLink(params.path, params.id).catch(this.report); });
    const workspace = this.app.workspace, vault = this.app.vault;
    this.registerEvent(workspace.on("file-menu", (menu, file, source) => {
      if (source !== "more-options" || !(file instanceof TFile) || file.extension !== "md") return;
      if (this.latestReceipt(true, file.path)) menu.addItem(item => item.setTitle(tr("查看最近修改", "Review latest change")).setIcon("file-diff")
        .onClick(() => { this.latestReceipt(false, file.path); }));
      menu.addItem(item => item.setTitle(tr("在段落前显示作者", "Show authors before paragraphs")).setChecked(this.preferences.showAuthors)
        .onClick(() => this.setShowAuthors(!this.preferences.showAuthors)));
    }));
    this.registerEvent(workspace.on("file-open", file => {
      this.syncFile(file ?? workspace.getActiveFile());
      this.authorEditors.refresh();
      this.syncReadingAuthors();
      if (this.hasReadableUnread()) this.scheduleAck(true);
    }));
    this.registerEvent(workspace.on("layout-change", this.syncReadingAuthors));
    this.registerEvent(workspace.on("active-leaf-change", leaf => {
      if (leaf?.view instanceof MarkdownView && leaf.view.file) this.syncFile(leaf.view.file);
      this.syncCommentViews();
      if (this.hasReadableUnread()) this.scheduleAck(true);
    }));
    this.registerEvent(workspace.on("layout-change", () => {
      this.syncCommentViews();
      if (this.hasReadableUnread()) this.scheduleAck(true);
    }));
    this.registerEvent(workspace.on("editor-change", (_editor, info) => {
      if (info.file?.path === this.comments.path) this.comments.contentsEdited();
    }));
    this.registerEvent(vault.on("create", file => this.track(file, "create")));
    this.registerEvent(vault.on("modify", file => { this.invalidateSnapshotCache(file.path); this.track(file, "modify"); this.companion.modified(file.path); if (file.path === this.comments.path) this.comments.contentsEdited(); }));
    this.registerEvent(vault.on("rename", (file, oldPath) => {
      this.invalidateSnapshotCache(file instanceof TFile ? oldPath : undefined);
      this.invalidateSnapshotCache(file.path);
      this.companion.invalidate(oldPath, file.path);
      this.track(file, "rename", oldPath);
      this.inline?.renameNote(oldPath, file.path);
      if (!(file instanceof TFile) || /\.md$/i.test(oldPath)) {
        this.chat.renameNote(oldPath, file.path);
        void inlineDrafts.rename(oldPath, file.path).catch(this.report);
        const next = file.path;
        this.authorEditors.flush();
        if (file instanceof TFile) {
          void this.authorship.rename(oldPath, next);
          void this.history.rename(oldPath, next).catch(this.report);
        } else {
          const files = vault.getMarkdownFiles();
          void moveFolderHistory(this.history, oldPath, next, files).catch(this.report);
          for (const child of files) if (child.path.startsWith(next + "/")) {
            void this.authorship.rename(oldPath + child.path.slice(next.length), child.path);
          }
        }
      }
      this.syncReadingAuthors();
      this.applied.renameNote(oldPath, file.path);
      const move = file instanceof TFile ? this.titleMoves.get(file) : undefined;
      if (move?.from === oldPath) move.migration ??= this.moveComments(oldPath, file.path);
      else void this.moveComments(oldPath, file.path);
    }));
    this.registerEvent(vault.on("delete", file => {
      this.invalidateSnapshotCache(file instanceof TFile ? file.path : undefined);
      this.companion.invalidate(file.path);
      this.track(file, "delete");
      this.authorEditors.flush();
      const forget = (item: TAbstractFile) => {
        if (item instanceof TFile && item.extension === "md") void this.authorship.remove(item.path);
      };
      if (file instanceof TFolder) Vault.recurseChildren(file, forget);
      else forget(file);
      if (this.lastFile === file) this.lastFile = undefined;
      for (const [key, entry] of this.commentDrafts) {
        if (entry.path === file.path || entry.path?.startsWith(file.path + "/")) this.dropCommentDraft(key);
      }
      for (const key of this.drafts?.keys() ?? []) {
        const path = key.startsWith("comment:") ? this.drafts!.pathOf(key) : undefined;
        if (path === file.path || path?.startsWith(file.path + "/")) this.drafts!.drop(key);
      }
      this.inline?.forgetNote(file.path);
      void this.inlineDrafts?.removeNote(file.path);
      this.applied.clearNote(file.path);
      void this.comments.delete(file.path).catch(this.report);
    }));
    const chatReady = this.chat.init().then(() => {
      if (!this.disposed && this.drafts) {
        const known = new Set(this.chat.entries.map(entry => "chat:" + entry.id));
        for (const key of this.drafts.keys()) if (key.startsWith("chat:") && key !== "chat:" && !known.has(key)) {
          this.drafts.drop(key);
          this.chatDrafts.delete(key.slice(5));
        }
      }
      return this.seedMissingPreferences();
    }).catch(this.report);
    workspace.onLayoutReady(() => {
      if (this.disposed) return;
      // Only inline recovery resolves ranges against the vault index, empty during cold startup.
      void this.inline.persistQueue(new QueueJournal(this.storage, "inline", this.report), this.actions.remove).catch(this.report);
      this.float = workspace.containerEl.createDiv({ cls: "miao-float-host" });
      void chatReady.then(() => {
        if (this.disposed) return;
        this.companion.start();
        this.warmCatalogs();
        void this.pickInstalledDefault();
      });
      this.syncFile(workspace.getActiveFile());
      this.syncReadingAuthors();
      if (workspace.getLeavesOfType(CHAT_VIEW).length) this.shape = "docked";
      if (this.shape === "docked") void this.setShape("docked").catch(this.report);
      else this.refresh();
    });

  }
  private warmCatalogs(): void {
    clearTimeout(this.catalogWarmTimer);
    this.catalogWarmTimer = setTimeout(() => {
      if (this.disposed) return;
      for (const agent of enabledAgents(this.preferences.enabled)) {
        const entry = this.cachedCatalogs[agent];
        const override = this.preferences[`${agent}Path`].trim();
        if (!entry || (entry.pathOverride ?? "") !== override || Date.now() - entry.updatedAt >= CATALOG_CACHE_TTL_MS) {
          void this.runtimeSelection.load(false, agent);
        }
      }
    }, 300);
  }
  override onunload(): void {
    clearTimeout(this.catalogWarmTimer);
    this.disposed = true;
    this.syncAckListeners();
    this.companion?.dispose();
    for (const action of this.commentActions) action.remove();
    this.commentActions.clear();
    this.reading?.destroy();
    this.reading = undefined;
    for (const layer of this.readings.values()) layer.destroy();
    this.readings.clear();
    this.authorEditors?.flush();
    for (const reader of this.authorReaders.values()) reader.detach();
    this.authorReaders.clear();
    void this.authorship?.dispose().catch(this.report);
    this.chat?.dispose();
    this.comments?.dispose();
    this.inline?.dispose();
    this.presence.dispose();
    this.applied.dispose();
    for (const runtime of Object.values(this.runtimes)) runtime.adapter.stopAll();
    this.piCatalog.dispose();
    this.agyCatalog.dispose();
    this.agy.dispose();
    this.opencodeCatalog.dispose();
    this.opencode.dispose();
    this.discovery.dispose();
    this.codex.dispose();
    this.claude.dispose();
    if (this.float) { unmount(this.float); this.float.remove(); }
    if (this.drafts) {
      this.drafts.close();
      this.chatDrafts.clear();
      this.commentDrafts.clear();
    } else {
      for (const draft of this.chatDrafts.values()) draft.dispose(this.actions);
      for (const key of this.commentDrafts.keys()) this.dropCommentDraft(key);
    }
  }
  private registerCoreCommands(): void {
    this.addCommand({ id: "toggle-vault-chat", name: tr("显示或隐藏对话", "Toggle chat"), callback: () => this.toggleChat() });
    this.addCommand({
      id: "toggle-chat-dock", name: tr("切换悬浮窗与右侧停靠栏", "Switch between floating chat and the right sidebar"),
      callback: () => { void this.setShape(this.shape === "docked" ? this.lastFloating : "docked").catch(this.report); }
    });
    this.addCommand({
      id: "new-vault-chat", name: tr("新建对话", "New chat"),
      callback: () => {
        this.chat.newChat();
        void this.setShape(this.shape === "docked" ? "docked" : "expanded").catch(this.report);
      }
    });
    this.addCommand({ id: "show-note-comments", name: tr("查看当前笔记评论", "Show comments on the current note"), callback: () => this.showComments() });
    this.addCommand({
      id: "comment-on-selection", name: tr("评论选区", "Comment on selection"),
      editorCallback: (editor, view) => this.commentOnSelection(editor, view instanceof MarkdownView ? view : undefined)
    });
  }
  private async pickInstalledDefault(): Promise<void> {
    if (this.disposed || this.hadSettingsFile) return;
    for (const agent of AGENT_ORDER) {
      if (this.preferences.enabled[agent] === false) continue;
      try {
        const found = await this.detectAgent(agent);
        if (this.disposed || this.hadSettingsFile) return;
        this.availability[agent] = { status: "ready", version: found.version, binary: found.binary };
        if (this.preferences.agent !== agent) {
          this.preferences.agent = agent;
          const def = this.preferences.defaults[agent];
          this.runtimeSelection.adopt({ agent, model: def?.model ?? "", thinking: def?.thinking ?? "" });
          this.chatRuntime.restore(this.entryChoice("chat"));
          this.commentRuntime.restore(this.commentDefaultChoice());
        }
        this.hadSettingsFile = true;
        this.savePreferences();
        return;
      } catch (failure) {
        this.availability[agent] = classifyDetect(this.preferences[`${agent}Path`], failure);
      }
    }
  }
  private persistUserChoice = (choice: RuntimeChoice) => {
    if (this.disposed || this.preferences.enabled[choice.agent] === false) return;
    rememberHarnessChoice(this.preferences, choice);
    this.runtimeSelection.adopt(choice);
    this.hadSettingsFile = true;
    this.savePreferences();
    // Keep the picker that just changed; other new-entry selectors follow settings.
    if (!this.chat?.session && (this.chatRuntime.value.agent !== choice.agent ||
        this.chatRuntime.value.model !== choice.model || this.chatRuntime.value.thinking !== choice.thinking)) {
      this.chatRuntime.restore(this.entryChoice("chat"));
    }
    if (this.commentRuntime) this.commentRuntime.restore(this.commentDefaultChoice());
  };
  private async findRememberedHistory(): Promise<ChatSession | undefined> {
    for (const entry of this.chat.entries) {
      const session = await this.chat.peek(entry.id);
      if (sessionHasRememberedChoice(session)) return session;
    }
  }
  private async seedMissingPreferences(): Promise<void> {
    if (this.disposed || this.hadSettingsFile) return;
    const history = await this.findRememberedHistory();
    if (this.disposed || this.hadSettingsFile || !seedPreferencesFromHistory(this.preferences, history)) return;
    this.hadSettingsFile = true;
    const agent = firstEnabled(this.preferences.enabled, this.preferences.agent);
    const def = this.preferences.defaults[agent];
    this.runtimeSelection.adopt({ agent, model: def?.model ?? "", thinking: def?.thinking ?? "" });
    const current = this.chat.session;
    const blank = current && current.messages.length === 0 && !sessionHasRememberedChoice(current);
    if (!current || blank) {
      const next = this.entryChoice("chat");
      this.chatRuntime.restore(next);
      if (blank) this.chat.rememberRuntime(next);
    }
    this.commentRuntime.restore(this.commentDefaultChoice());
    this.savePreferences();
  }
  private settingsChanged = () => {
    this.hadSettingsFile = true;
    syncSettingMirrors(this.preferences);
    for (const agent of AGENT_ORDER) {
      const key = `${agent}Path` as const;
      const changed = this.pathSnapshot[key] !== this.preferences[key];
      if (changed || !this.preferences.enabled[agent]) {
        for (const w of this.companion.data.watches) {
          if (!w.paused && w.runtime.agent === agent && (w.running || w.used < w.limit)) {
            w.reason = tr("Agent 已停用或路径发生变化。请核对后再继续。", "The agent was disabled or its path changed. Check its settings before continuing.");
            this.companion.pause(w);
          }
        }
      }
      if (changed) {
        this.pathSnapshot[key] = this.preferences[key];
        this.invalidateAgent(agent);
      }
    }
    const enabled = enabledAgents(this.preferences.enabled);
    this.runtimeSelection.setEnabledAgents(enabled);
    for (const agent of enabled) {
      if (!this.runtimeSelection.hasCatalog(agent)) void this.runtimeSelection.load(false, agent);
    }
    if (!this.chat.session || !this.preferences.enabled[this.chatRuntime.value.agent]) {
      this.chatRuntime.restore(this.entryChoice("chat"), false);
    }
    // New comment drafts pick up entry defaults; open drafts keep their forked selector.
    if (!this.preferences.enabled[this.commentRuntime.value.agent] ||
        this.preferences.entryAgents.comment !== "personal") {
      this.commentRuntime.restore(this.commentDefaultChoice(), false);
    }
    this.savePreferences();
    this.refresh();
  };
  private savePreferences(): void {
    const data = structuredClone(this.preferences);
    void this.saves.run(() => this.saveData(data)).catch(this.report);
  }
  private setShowAuthors = (value: boolean) => {
    this.preferences.showAuthors = value;
    this.savePreferences();
    this.authorEditors.refresh();
    this.syncReadingAuthors();
  };
  private syncReadingAuthors = () => {
    if (this.disposed) return;
    const stale = new Set(this.authorReaders.keys());
    if (this.preferences.showAuthors) for (const { view } of this.app.workspace.getLeavesOfType("markdown")) {
      if (!(view instanceof MarkdownView) || !view.file || view.getMode() !== "preview") continue;
      const preview = this.commentViewport(view);
      if (!preview?.isConnected) continue;
      stale.delete(view);
      const current = this.authorReaders.get(view);
      if (current?.path === view.file.path && current.preview === preview) continue;
      current?.detach();
      this.authorReaders.set(view, {
        path: view.file.path, preview, detach: attachReadingAuthors(view, preview, this.authorship)
      });
    }
    for (const view of stale) {
      this.authorReaders.get(view)?.detach();
      this.authorReaders.delete(view);
    }
  };
  private entryChoice(entry: "chat" | "slash"): RuntimeChoice {
    const agent = resolveEntryAgent(this.preferences.entryAgents[entry], this.preferences.agent);
    const safe = this.preferences.enabled[agent] ? agent : firstEnabled(this.preferences.enabled, this.preferences.agent);
    const def = this.preferences.defaults[safe];
    return { agent: safe, model: def?.model ?? "", thinking: def?.thinking ?? "" };
  }
  private commentDefaultChoice(): RuntimeChoice {
    const entry = this.preferences.entryAgents.comment;
    const agent = entry === "personal"
      ? this.preferences.agent
      : resolveEntryAgent(entry, this.preferences.agent);
    const safe = this.preferences.enabled[agent] ? agent : firstEnabled(this.preferences.enabled, this.preferences.agent);
    const def = this.preferences.defaults[safe];
    return { agent: safe, model: def?.model ?? "", thinking: def?.thinking ?? "" };
  }
  private syncChatRuntime = (): void => {
    if (this.disposed || !this.chatRuntime || !this.chatRuntimeBinder) return;
    const changed = this.chatRuntimeBinder.sessionId !== this.chat.session?.id;
    if (changed) this.chatRuntime.useScope(this.chat.session);
    this.chatRuntimeBinder.sync();
  };
  private invalidateAgent(agent: AgentKind): void {
    const discovery = agent === "pi" ? this.discovery : this[agent];
    discovery.invalidate();
    if (agent === "opencode") this.opencodeCatalog.invalidate();
    if (agent === "agy") this.agyCatalog.invalidate();
    if (agent === "pi") this.piCatalog.invalidate();
    this.runtimeSelection.invalidate(agent);
    if (this.availability[agent].status !== "disabled") this.availability[agent] = { status: "unknown" };
  }
  private async detectAgent(agent: AgentKind, refresh = false): Promise<FoundRuntime> {
    const discovery = agent === "pi" ? this.discovery : this[agent];
    return discovery.detect(this.preferences[`${agent}Path`], refresh);
  }
  private async recordHistory(notePath: string, source: HistorySource, info: {
    engine: AgentKind; prompt: string; before: string; after: string;
    title?: { before: string; after: string };
    location?: { from?: number; to?: number; target?: string };
  }): Promise<void> {
    if (this.disposed) return;
    if (info.before === info.after && (!info.title || info.title.before === info.title.after)) return;
    try {
      await this.history.record(notePath, {
        engine: info.engine, prompt: info.prompt, source,
        location: info.location, before: info.before, after: info.after, title: info.title
      });
      this.authorship.recorded(notePath);
    } catch (error) { this.report(error); }
  }
  private async bindNoteHistory(note: NoteContext | undefined, gate: NoteGate) {
    if (!note) return;
    const current = await readChatNote(note, gate, path => this.app.vault.read(this.markdownFile(path)),
      path => this.findMarkdownView(path));
    const liveBody = this.adapter.getFullPath(current.path);
    const location: AgentLocation = {
      note: current.path,
      anchor: current.anchor,
      files: { body: liveBody },
      tools: { history: this.helpers.historyTool },
      historyRoot: this.historyRoot
    };
    // Controlled staging body — tools never write the live vault path directly.
    return prepareHistoryBinding(location, this.helpers.piExtension, undefined, { liveBody, snapshot: current.snapshot });
  }
  private async execute(cwd: string, input: TurnRequest, observer: RuntimeObserver): Promise<void> {
    const { history, followSource, ...request } = input;
    request.signal.throwIfAborted();
    const path = request.mcpConfigFile && request.env?.MIAO_NOTE;
    const file = path ? this.app.vault.getAbstractFileByPath(path) : undefined;
    const readLatest = path && file instanceof TFile ? async () => {
      if (this.disposed || request.signal.aborted || this.app.vault.getAbstractFileByPath(path) !== file)
        throw new Error("The note has moved or the task has ended.");
      return this.readNote(path);
    } : undefined;
    const agent = (request.runtime ?? this.chatRuntime.value).agent;
    const act = readLatest && typeof path === "string" ? async (action: CommentAction) => {
      const valid = () => !this.disposed && !request.signal.aborted &&
        this.app.vault.getAbstractFileByPath(path) === file;
      if (action.follow) {
        if (!valid()) throw new Error("The note has moved or the task has ended.");
        const origin = request.commentThreadId ? { kind: "comment" as const, target: request.commentThreadId }
          : request.chatId ? { kind: "chat" as const, target: request.chatId } : undefined;
        if (!origin) throw new Error("Schedule follow-ups from a chat or comment.");
        return this.companion.follow(origin, path, request.runtime ?? this.chatRuntime.value, action, followSource?.());
      }
      const result = await this.comments.leaveAgentComment(path, agent, action, request.commentThreadId, valid);
      if (valid()) {
        const signal: Signal = { kind: "comment", path, target: result.threadId, message: result.messageId,
          title: AGENT_DISPLAY[agent] + " · " + action.text.slice(0, 72) };
        if (!this.isSignalVisible(signal)) {
          this.companion.add(signal);
          this.scheduleAck(true);
        }
      }
      return result;
    } : undefined;
    const [helpers, binding] = await Promise.all([
      this.helpers.ensure().then(() => ({ ok: true as const }), error => ({ ok: false as const, error })),
      bindConversation(request, history ?? [], this.helpers.historyTool, this.helpers.piExtension, readLatest, act).catch(this.report)
    ]);
    try {
      // Dispose a binding even if helper verification failed concurrently.
      if (!helpers.ok) throw helpers.error;
      if (binding) {
        request.mcpConfigFile = binding.mcpConfigFile;
        request.piExtension = binding.piExtension;
        request.env = binding.env;
      }
      await this.executeRuntime(cwd, request, observer);
    } finally {
      if (binding) await binding.dispose().catch(error => console.warn("Miao: conversation binding cleanup failed", error));
    }
  }
  private async executeRuntime(cwd: string, request: TurnRequest, observer: RuntimeObserver): Promise<void> {
    if (this.disposed || request.signal.aborted) throw new DOMException(tr("已停止", "Stopped"), "AbortError");
    const selection = request.runtime ?? this.chatRuntime.value;
    if (this.preferences.enabled[selection.agent] === false) {
      throw new Error(AGENT_DISPLAY[selection.agent] + tr(" 已在设置中停用，请在设置中启用或切换其他 Agent。", " is disabled. Enable it in settings or switch to another agent."));
    }
    const runtime = this.runtimes[selection.agent];
    if (!runtime) throw new Error(tr("所选 Agent 暂不可用，请检查插件设置。", "The selected agent is unavailable. Check the plugin settings."));
    const found = await runtime.find();
    if (this.disposed || request.signal.aborted) throw new DOMException(tr("已停止", "Stopped"), "AbortError");
    const images = request.images.map(image => image.startsWith("attachments/") ? this.attachmentPath(image) : image);
    await this.acp.run(runtime.adapter, {
      ...request, ...found, partner: AGENT_DISPLAY[selection.agent], fullAccess: this.fullAccess === true, cwd, images, model: selection.model, thinking: selection.thinking,
      sessionDir: this.adapter.getFullPath(this.storage.path("pi-sessions")),
      mcpConfigFile: request.mcpConfigFile, piExtension: request.piExtension,
      // found.env first so expanded CLI PATH wins; binding only adds MIAO_* keys.
      env: request.env ? { ...found.env, ...request.env } : found.env
    }, observer);
  }
  private attachmentPath(relative: string): string {
    if (!/^attachments\/[0-9a-f-]+\.(png|jpg|webp|gif)$/i.test(relative)) throw new Error(tr("图片附件路径无效。", "Invalid image attachment path."));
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
    const nextPath = this.lastFile?.path;
    void this.comments.open(nextPath).catch(this.report);
    this.refresh();
  }
  private readonly announcedUndo = new WeakSet<object>();
  private undoNotice?: Notice;
  private undoTarget?: object;
  private presenceActive = false;
  private syncPresence = (): void => {
    if (this.disposed || !this.comments || !this.chat) return;
    const active = !!this.chat.active || !!this.comments.active.size || !!this.inline?.busy;
    if (!active && !this.presenceActive) return;
    this.presenceActive = active;
    this.companion.busy(active);
    const path = this.comments.path;
    const source = path && this.comments.active.size ? this.findEditor(path)?.getValue() : undefined;
    syncWorkPresence(this.presence, this.comments, this.chat, source);
  };
  private openInlineAi(editor: Editor, view: MarkdownView): void {
    const path = view.file?.path;
    if (!path || !this.inline) return;
    const { range, snapshot } = inlineSelection(editor);
    const session = this.inline.openCompose(path, range, "", snapshot);
    focusInlineCompose(session.id);
  }
  private commentSignature?: { path?: string; count: number; draft: boolean; parked: number; rail?: boolean; revision: number };
  private syncCommentViews = (force = true): void => {
    if (this.disposed) return;
    const { path, draft, parkedDrafts, railOverride, contentRevision, resolveUndo: undo } = this.comments;
    const count = this.comments.threads.reduce((sum, thread) => sum + Number(!this.comments.isHistorical(thread)), 0);
    const last = this.commentSignature;
    if (!force && last && last.revision !== contentRevision && last.path === path && last.count === count &&
      last.draft === !!draft && last.parked === parkedDrafts.length && last.rail === railOverride && undo === this.undoTarget) {
      last.revision = contentRevision;
      for (const layer of this.readings.values()) layer.refresh();
      return;
    }
    this.commentSignature = { path, count, draft: !!draft, parked: parkedDrafts.length, rail: railOverride, revision: contentRevision };
    if (undo !== this.undoTarget) {
      this.undoNotice?.hide();
      this.undoNotice = undefined;
      this.undoTarget = undo;
    }
    if (undo && !this.announcedUndo.has(undo)) {
      this.announcedUndo.add(undo);
      const path = this.comments.path;
      const fragment = document.createDocumentFragment();
      fragment.append(tr("已将评论移入历史记录  ", "Comment moved to history  "));
      const button = document.createElement("button");
      button.textContent = tr("撤销", "Undo");
      fragment.append(button);
      const toast = this.undoNotice = new Notice(fragment, 6500);
      button.onclick = () => {
        if (this.comments.path === path && this.comments.resolveUndo === undo) {
          void reopenComment({ comments: this.comments, reveal: this.revealComment }, undo.id).catch(this.report);
        }
        toast.hide();
      };
    }
    this.syncCommentActions(count);
    this.syncReading();
  };
  private syncCommentActions(count = this.comments.threads.filter(thread => !this.comments.isHistorical(thread)).length): void {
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
      const hasOpen = activeCount || (view.file?.path === this.comments.path && (this.comments.draft || this.comments.parkedDrafts.length));
      const hasRail = hasOpen || (view.file?.path === this.comments.path && this.comments.threads.length > 0);
      const expanded = !!hasRail && this.comments.railExpanded(this.isWide(view));
      const label = hasOpen ? tr(
        `${expanded ? "收起" : "展开"}评论栏（${activeCount} 条进行中）`,
        `${expanded ? "Collapse" : "Expand"} comments (${activeCount} active)`
      ) : tr("查看历史评论", "View comment history");
      if (action.getAttribute("aria-label") !== label) action.setAttribute("aria-label", label);
      if (hasRail) action.setAttribute("aria-expanded", String(expanded));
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
    if (!this.comments.draft && !this.comments.parkedDrafts.length && !this.comments.threads.length) { this.showComments(); return; }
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
    const stale = new Set(this.readings.keys());
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView) || view.file?.path !== this.comments.path || view.getMode() !== "preview") continue;
      const preview = this.commentViewport(view);
      if (!preview?.isConnected) continue;
      stale.delete(view);
      const current = this.readings.get(view);
      if (current?.preview === preview) current.refresh();
      else {
        current?.destroy();
        this.readings.set(view, new ReadingCommentLayer(view, preview, this.commentBridge));
      }
    }
    for (const view of stale) {
      this.readings.get(view)?.destroy();
      this.readings.delete(view);
    }
    const active = this.commentView();
    this.reading = active ? this.readings.get(active) : [...this.readings.values()][0];
  }
  private latestReceipt(checking: boolean, path = this.app.workspace.getActiveFile()?.path): boolean {
    if (!path || this.disposed) return false;
    const cm = (this.findEditor(path) as { cm?: import("@codemirror/view").EditorView } | undefined)?.cm;
    if (!cm) return false;
    const entries = this.applied.list(path);
    const entry = entries.filter(item => !item.hidden && item.ranges.length).at(-1);
    if (!entry) return false;
    if (!checking) {
      const first = receiptGroups(cm.state.doc, entry, entries)?.[0];
      if (!first) return false;
      revealSlash(cm, entry.id, first.first, true);
    }
    return true;
  }

  private syncInlineReceipts = (): void => {
    this.syncPresence();
    this.reconcileSlashUnread();
    for (const entry of this.applied.list()) {
      if (entry.source !== "slash") continue;
      const session = this.inline.sessions.get(entry.id.slice("slash:".length));
      if (session?.editRecord?.status !== "applied" || session.editRecord.reverted) this.applied.remove(entry.id);
      else this.applied.setHidden(entry.id, !session.quiet);
    }
    if (this.companion?.data.findings.some(f => !f.read && f.kind === "slash" && (!f.path || f.path === this.lastFile?.path))) {
      this.scheduleAck(true);
    }
  };

  private showInlineEdit(notice: import("./core/inlineAgent").InlineAppliedNotice): void {
    // The body is already persisted. A stale editor or unavailable Notice
    // must not turn a successful write into a conflict with a second draft.
    try { this.presentInlineEdit(notice); }
    catch (error) { console.warn("Miao: cannot display inline edit", error); }
  }

  private presentInlineEdit(notice: import("./core/inlineAgent").InlineAppliedNotice): void {
    if (this.disposed) return;
    const { sessionId, notePath, edit, changed } = notice;
    const session = this.inline?.sessions.get(sessionId);
    const agent = session?.messages.at(-1)?.agent ?? session?.runtime.agent ?? "pi";
    const author = AGENT_LABELS[agent];
    const ranges = changed?.length ? changed : [];
    const appliedId = "slash:" + sessionId;
    const revealBlock = () => {
      if (!session) return;
      const editor = this.findEditor(session.notePath);
      if (!editor) return;
      const from = editor.offsetToPos(session.range.from);
      editor.scrollIntoView({ from, to: from }, true);
    };
    this.applied.record({
      id: appliedId,
      notePath,
      agent,
      source: "slash",
      written: edit.appliedText,
      hidden: !session?.quiet,
      ranges,
      author,
      actions: {
        viewProcess: (() => {
          const hasTools = processLength(session?.segments ?? []) > 0;
          const hasReply = !!(session?.liveText || session?.messages.at(-1)?.text);
          if (!hasTools && !hasReply) return undefined;
          return () => {
            if (this.disposed) return;
            revealBlock();
            if (hasTools) this.inline.setExpanded(sessionId, true);
            const el = document.querySelector(`[data-miao-inline="${CSS.escape(sessionId)}"]`);
            el?.scrollIntoView({ block: "nearest" });
          };
        })(),
        viewLabel: processLength(session?.segments ?? []) > 0 ? tr("查看过程", "View steps") : tr("查看说明", "View explanation"),
        undo: canUndoEdit(edit) ? async () => {
          try {
            await this.inline.undo(sessionId, edit);
            if (edit.reverted) this.applied.remove(appliedId);
          } catch (error) { this.report(error); }
        } : undefined,
        continueAdjust: () => {
          if (session?.editRecord !== edit) return;
          revealBlock();
          this.inline.resumeCompose(sessionId);
          focusInlineCompose(sessionId);
        }
      }
    });
  }
  private async revealChatMessage(chatId: string, messageId: string, focus = false): Promise<boolean> {
    if (this.disposed || this.chat.session?.id !== chatId) return false;
    this.chat.requestReveal(chatId, messageId);
    for (let frame = 0; frame < 2; frame++) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      if (this.disposed || this.chat.session?.id !== chatId) return false;
      if (focus) {
        const input = document.querySelector<HTMLElement>(".miao-chat .miao-composer-input");
        input?.focus({ preventScroll: true });
        if (input) focus = false;
      }
      const row = document.querySelector(`.miao-chat [data-miao-message="${CSS.escape(messageId)}"]`);
      if (row) {
        row.scrollIntoView({ block: "center" });
        return true;
      }
    }
    return false;
  }

  private showChatEdits(chatId: string, reply: Message): void {
    if (this.disposed || !reply.agent || !reply.fileUndo) return;
    const agent = reply.agent;
    const open = async (focus: boolean) => {
      await this.chat.select(chatId);
      if (this.disposed || this.chat.session?.id !== chatId) return;
      await this.setShape(this.shape === "docked" ? "docked" : "expanded");
      await this.revealChatMessage(chatId, reply.id, focus);
    };
    reply.fileUndo.forEach((edit, index) => {
      const id = `chat:${chatId}:${reply.id}:${index}`;
      if (edit.reverted) { this.applied.remove(id); return; }
      if (!/\.md$/i.test(edit.path) || this.applied.get(id)) return;
      const ranges = changedRanges(edit.before ?? "", edit.after);
      if (!ranges.length) return;
      this.applied.record({
        id, source: "chat", notePath: edit.path, agent, author: AGENT_LABELS[agent], ranges, written: edit.after,
        actions: {
          viewProcess: () => {
            const editor = this.findEditor(edit.path) as { cm?: import("@codemirror/view").EditorView } | undefined;
            const mark = editor?.cm?.dom.querySelector<HTMLElement>(`[data-miao-applied="${CSS.escape(id)}"]`);
            if (mark) {
              mark.classList.add("is-flash");
              mark.scrollIntoView({ block: "center" });
              return;
            }
            void open(false).catch(this.report);
          },
          continueAdjust: () => {
            const range = ranges[0];
            const snippet = range ? edit.after.slice(range.from, Math.max(range.from, range.to)).trim() : "";
            if (snippet) this.chatDraft(chatId).quote(snippet);
            void open(true).catch(this.report);
          },
          // Never make a paragraph action undo an entire multi-file turn.
          undo: reply.fileUndo?.length === 1 && edit.before !== null ? async () => {
            try {
              if (this.chat.active || this.chat.undoing) throw new Error(tr("请在当前操作结束后撤销。", "Wait for the current operation to finish before undoing."));
              if (this.applied.get(id)?.notePath !== edit.path) throw new Error(tr("笔记已移动，无法在原位置撤销。", "The note has moved. Cannot undo the change at its original location."));
              await this.chat.undoFiles(reply.id, chatId);
            } catch (error) { this.report(error); }
          } : undefined
        }
      });
    });
  }

  private showCommentEdit(id: string, messageId: string, note = this.comments.path,
    thread: CommentThread | undefined = this.comments.threads.find(item => item.id === id),
    reply: Message | undefined = thread?.messages.find(item => item.id === messageId)): void {
    if (this.disposed || !note) return;
    const edit = reply?.editRecord;
    if (!thread || !reply || !edit || edit.status !== "applied") return;
    const agent = reply.agent ?? "pi";
    const author = AGENT_LABELS[agent];
    const before = edit.beforeApply ?? edit.base;
    const after = edit.appliedText ?? before;
    const ranges = before !== after ? changedRanges(before, after) : [];
    const appliedId = `comment:${id}:${messageId}`;
    const available = () => {
      const path = this.applied.get(appliedId)?.notePath;
      if (path && this.comments.path === path && this.comments.threads.some(t => t.id === id && !t.deleted)) return true;
      this.report(new Error(tr("请先打开这条评论所在的笔记。", "Open the note containing this comment first.")));
      return false;
    };
    const locate = (review: boolean) => {
      if (!available()) return;
      this.comments.selectInRail(id);
      this.revealComment(id);
      const view = this.commentView();
      if (!view) return;
      const root = view.contentEl;
      const doc = root.ownerDocument;
      const find = (attempt: number) => {
        if (this.disposed || this.comments.selected !== id || this.comments.path !== this.applied.get(appliedId)?.notePath) return;
        const card = doc.querySelector(`.miao-discussion [data-comment-id="${CSS.escape(id)}"]`) ??
          root.querySelector(`[data-comment-id="${CSS.escape(id)}"]`);
        if (!card && attempt < 12) { doc.defaultView?.requestAnimationFrame(() => find(attempt + 1)); return; }
        if (!review) card?.querySelector<HTMLElement>(".miao-composer-input, textarea")?.focus({ preventScroll: true });
        else card?.querySelector(`[data-miao-message="${CSS.escape(messageId)}"]`)?.scrollIntoView({ block: "nearest" });
      };
      doc.defaultView?.requestAnimationFrame(() => find(0));
    };
    this.applied.record({
      id: appliedId,
      notePath: note,
      agent,
      source: "comment",
      written: after,
      ranges,
      author,
      actions: {
        viewProcess: () => locate(true),
        undo: canUndoEdit(edit) ? async () => {
          if (!available()) return;
          try { await this.comments.resolveEdit(id, messageId, "undo"); }
          catch (error) { this.report(error); }
          finally { if (edit.reverted) this.applied.remove(appliedId); }
        } : undefined,
        continueAdjust: () => {
          const range = ranges[0];
          const snippet = range ? after.slice(range.from, Math.max(range.from, range.to)).trim() : "";
          if (snippet) this.commentProps().draftFor(id).quote(snippet);
          locate(false);
        }
      }
    });
  }
  private revealComment = (id: string): boolean => {
    const view = this.commentView();
    if (!view) return false;
    if (view.getMode() === "preview") {
      this.syncReading();
      for (const layer of this.readings.values()) layer.jump(id);
      this.reading?.jump(id);
      return !!this.reading || this.readings.size > 0;
    }
    const editor = this.commentViewport(view);
    if (!editor) return false;
    revealEditorComment(editor, id);
    return true;
  };
  private moveComments(from: string, to: string): Promise<void> {
    for (const draft of this.commentDrafts.values()) {
      if (draft.path === from || draft.path?.startsWith(from + "/")) draft.path = to + draft.path.slice(from.length);
    }
    this.drafts?.movePath(from, to);
    return this.comments.rename(from, to).catch(this.report);
  }
  private markdownFile(path: string): TFile {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension.toLowerCase() !== "md") throw new Error(tr("找不到该笔记，它可能已被移动或删除。", "Note not found. It may have been moved or deleted."));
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
    return this.findMarkdownView(path)?.editor;
  }
  private async readNote(path: string): Promise<string> {
    // Prefer the open source editor so merges see live typing, never a stale disk snapshot.
    const editor = this.findEditor(path);
    if (editor) return editor.getValue();
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) throw new Error(tr("找不到该笔记，它可能已被移动或删除。", "Note not found. It may have been moved or deleted."));
    return this.app.vault.read(file);
  }
  /**
   * Commit-boundary persistence check after a plugin write.
   * Saves the open editor once, then confirms both editor and disk still match
   * `expected`. Never copies disk→editor (that would wipe concurrent typing).
   */
  private async confirmNotePersisted(path: string, expected: string, view = this.findMarkdownView(path)): Promise<boolean> {
    if (view) {
      const editor = view.editor;
      if (view.file?.path !== path || view.getMode() !== "source" || editor.getValue() !== expected) return false;
      if (typeof view.save === "function") {
        try { await view.save(); } catch { return false; }
      }
      // User may have typed while save ran — do not treat that as a successful writeback.
      if (editor.getValue() !== expected) return false;
    }
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.path !== path) return false;
    try {
      return (await this.app.vault.read(file)) === expected;
    } catch {
      return false;
    }
  }
  private findMarkdownView(path: string): MarkdownView | undefined {
    const workspace = this.app.workspace;
    const current = workspace.getActiveViewOfType(MarkdownView) ?? workspace.getMostRecentLeaf()?.view;
    if (current instanceof MarkdownView && current.file?.path === path && current.getMode() === "source") return current;
    for (const leaf of workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (view instanceof MarkdownView && view.file?.path === path && view.getMode() === "source") return view;
    }
  }
  private async updateNote(path: string, transform: (text: string) => string): Promise<void> {
    await updateMarkdownNote(() => this.findEditor(path), fn => {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) throw new Error(tr("找不到该笔记，它可能已被移动或删除。", "Note not found. It may have been moved or deleted."));
      return this.app.vault.process(file, current => {
        if (file.path !== path) throw new Error(tr("笔记已移动，请重试。", "The note has moved. Try again."));
        return fn(current);
      });
    }, transform);
    this.comments.contentsEdited();
  }
  private readonly fileCache = new Map<string, { mtime: number; size: number; ctime: number; text: string }>();
  private snapshotChars = 0;
  private snapshotGeneration = 0;
  private invalidateSnapshotCache(name?: string): void {
    this.snapshotGeneration++;
    if (name === undefined) {
      this.fileCache.clear();
      this.snapshotChars = 0;
    } else {
      this.snapshotChars -= this.fileCache.get(name)?.text.length ?? 0;
      this.fileCache.delete(name);
    }
  }
  private vaultUndoAccess(noteGate: NoteGate): VaultUndoAccess {
    const root = this.adapter.getBasePath();
    const canonicalRoot = realpath(root);
    const safe = async (relative: string) => {
      const root = await canonicalRoot;
      const joined = path.resolve(root, relative);
      if (!path.relative(root, joined) || path.relative(root, joined).startsWith(".." + path.sep) || relative.split("/").some(part => part.startsWith(".")) ||
        (await realpath(joined)) !== joined) throw new Error(tr("无法撤销此文件的修改（不支持符号链接或隐藏文件）。", "Cannot undo changes to this file. Symbolic links and hidden files are unsupported."));
      return joined;
    };
    const disk = async (name: string) => {
      if (!await this.adapter.exists(name)) return null;
      await safe(name);
      return this.adapter.read(name);
    };
    const checkEditors = (name: string, text: string | null) => {
      for (const { view } of this.app.workspace.getLeavesOfType("markdown")) {
        if (view instanceof MarkdownView && view.file?.path === name && view.getMode() === "source" && view.editor.getValue() !== text)
          throw new Error(tr("编辑器内容与磁盘文件尚未同步，请先保存后再试。", "The editor and file on disk are out of sync. Save the note and try again."));
      }
    };
    return {
      update: async (name, transform) => {
        await safe(name);
        await noteGate.run(name, async () => {
          const original = await this.adapter.read(name);
          let written: { view: MarkdownView; text: string } | undefined;
          await this.updateNote(name, current => {
            // Capture the source view before the editor transaction can switch focus.
            const view = this.findMarkdownView(name);
            if (view) checkEditors(name, original);
            const text = transform(current);
            if (view && text !== current) written = { view, text };
            return text;
          });
          if (written && !await this.confirmNotePersisted(name, written.text, written.view))
            throw new Error(tr("编辑器已更新，但未能确认保存。请检查笔记内容。", "The editor was updated, but the save could not be confirmed. Check the note."));
        });
      },
      resolveTarget: value => {
        const name = path.relative(root, path.resolve(root, value.replace(/^@/, ""))).split(path.sep).join("/");
        return /\.md$/i.test(name) && !name.split("/").some(part => part.startsWith(".")) &&
          !name.startsWith(this.app.vault.configDir + "/") && !path.isAbsolute(name) ? name : undefined;
      },
      snapshot: async () => {
        // Real pre-write baselines only (never invent from post-write events, never
        // reuse a prior turn's map). Rank open/recent first within the 32MB cap;
        // per-file ceiling stays 512KB so large notes remain undoable.
        const files = this.app.vault.getMarkdownFiles();
        const baseline = new Map<string, string | undefined>(files.map(file => [file.path, undefined]));
        let budget = 32 * 1024 * 1024;
        const openPath = this.lastFile?.path;
        const now = Date.now();
        // Pure Q&A on large vaults: prefer open + recently touched notes so we
        // do not re-read the entire tree every turn; older files stay uncaptured.
        const recentMs = 48 * 60 * 60 * 1000;
        const ranked = [...files].sort((a, b) => {
          if (a.path === openPath) return -1;
          if (b.path === openPath) return 1;
          return (b.stat.mtime || 0) - (a.stat.mtime || 0);
        });
        const eligible = ranked.filter(file => {
          if (file.stat.size > 512 * 1024 || file.stat.size > budget) return false;
          if (files.length > 80 && file.path !== openPath && now - (file.stat.mtime || 0) > recentMs) return false;
          budget -= file.stat.size;
          return true;
        });
        for (let index = 0; index < eligible.length; index += 24) {
          await Promise.all(eligible.slice(index, index + 24).map(async file => {
            const name = file.path;
            try {
              const generation = this.snapshotGeneration;
              const { mtime, size } = file.stat;
              // Revalidate every ancestor as well as the leaf, even on a cache hit.
              const stat = await lstat(await safe(name));
              if (!stat.isFile()) return;
              const cached = this.fileCache.get(name);
              const hit = cached && cached.mtime === mtime && cached.size === size &&
                cached.ctime === stat.ctimeMs && stat.size === size;
              const disk = hit ? cached.text : await this.app.vault.read(file);
              if (file.path !== name || file.stat.mtime !== mtime || file.stat.size !== size) return;
              if (!hit && generation === this.snapshotGeneration && stat.size === size && disk.length <= 512 * 1024) {
                this.snapshotChars -= this.fileCache.get(name)?.text.length ?? 0;
                this.fileCache.set(name, { mtime, size, ctime: stat.ctimeMs, text: disk });
                this.snapshotChars += disk.length;
                while (this.snapshotChars > 32 * 1024 * 1024) {
                  const oldest = this.fileCache.keys().next().value!;
                  this.snapshotChars -= this.fileCache.get(oldest)!.text.length;
                  this.fileCache.delete(oldest);
                }
              }
              const editor = this.findEditor(name);
              if (!editor || editor.getValue() === disk) baseline.set(name, disk);
            } catch { /* Unreadable files have no safe rollback baseline. */ }
          }));
        }
        return baseline;
      },
      disk,
      readForUndo: async name => {
        const text = await disk(name);
        const file = this.app.vault.getAbstractFileByPath(name);
        if (text !== null && (!(file instanceof TFile) || file.path !== name)) throw new Error(tr("笔记仍在索引中，请稍后重试。", "The note is still being indexed. Try again later."));
        checkEditors(name, text);
        return text;
      },
      removeCreated: async (name, expected) => {
        const file = this.app.vault.getAbstractFileByPath(name);
        if (!(file instanceof TFile)) {
          if (await this.adapter.exists(name)) throw new Error(tr("笔记仍在索引中，请稍后重试。", "The note is still being indexed. Try again later."));
          return;
        }
        await safe(name);
        if (await this.app.vault.read(file) !== expected || file.path !== name) {
          throw new Error(tr("该新建笔记此后已被修改，未移入回收站。", "The new note has been edited since it was created, so it was kept."));
        }
        checkEditors(name, expected);
        if (!await this.app.fileManager.trashFile(file)) throw new Error(tr("未能将笔记移入回收站，请手动删除。", "Could not move the note to the trash. Delete it manually."));
      }
    };
  }
  private noteContext = (): NoteContext | undefined => {
    const note = this.lastFile;
    return note && { path: note.path, title: note.basename };
  };
  private currentNoteView = (): MarkdownView | undefined => {
    // The sidebar can own focus. Never borrow a selection from another split.
    const workspace = this.app.workspace;
    const view = workspace.getActiveViewOfType(MarkdownView) ?? workspace.getMostRecentLeaf()?.view;
    return view instanceof MarkdownView ? view : undefined;
  };
  private fileJump = 0;
  private openFile = (path: string, edit?: FileUndo, index = 0): void => {
    void this.openEditLocation(path, edit, index).catch(this.report);
  };

  private async openEditLocation(path: string, edit?: FileUndo, index = 0): Promise<void> {
    const jump = ++this.fileJump;
    const { workspace, vault } = this.app;
    const file = vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.path !== path || (edit && edit.path !== path))
      throw new Error(tr("找不到原文件，它可能已被移动或删除。", "Original file not found. It may have been moved or deleted."));
    const recent = workspace.getMostRecentLeaf();
    const matches = (leaf: typeof recent) => leaf?.view instanceof MarkdownView && leaf.view.file === file;
    const existing = matches(recent) ? recent : workspace.getLeavesOfType("markdown").find(matches);
    const leaf = existing ?? workspace.getLeaf(edit ? "tab" : false);
    if (existing) await workspace.revealLeaf(leaf);
    else await leaf.openFile(file);
    if (!edit || this.disposed || jump !== this.fileJump) return;
    const view = leaf.view;
    if (!(view instanceof MarkdownView) || view.file !== file || file.path !== path) return;
    const source = view.getMode() === "source";
    const text = source ? view.editor.getValue() : await vault.read(file);
    if (this.disposed || jump !== this.fileJump || leaf.view !== view || view.file !== file || file.path !== path ||
        source !== (view.getMode() === "source")) return;
    const target = !edit.reverted && locateEdit(edit.before, edit.after, text, index);
    if (!target) throw new Error(tr("正文已变化，无法准确定位这次修改。", "The note has changed. Cannot locate this edit reliably."));
    const prefix = text.replace(/\r\n/g, "\n").slice(0, target.from);
    const line = prefix.split("\n").length - 1;
    if (source) {
      const from = { line, ch: prefix.length - prefix.lastIndexOf("\n") - 1 };
      view.editor.scrollIntoView({ from, to: from }, true);
      const cm = (view.editor as { cm?: import("@codemirror/view").EditorView }).cm;
      if (cm && line < cm.state.doc.lines) flashEditLine(cm, line);
    } else view.setEphemeralState({ line });
  }

  private ackFrame?: number;
  private ackFollowFrame?: number;
  private ackListening = false;
  private readonly onAckFocus = () => { this.scheduleAck(); };
  private readonly onAckVisibility = () => {
    if (typeof document !== "undefined" && document.visibilityState === "visible") this.scheduleAck();
  };
  private readonly onAckScroll = (event: Event) => {
    const target = event.target;
    if (target instanceof Element && target.matches(".miao-chat-log, .miao-comment-messages, .miao-rail-scroll, .miao-comment-list, .cm-scroller, .markdown-preview-view")) {
      this.scheduleAck();
    }
  };

  private hasReadableUnread(): boolean {
    return !!this.companion?.data.findings.some(f => !f.read && f.kind !== "watch");
  }

  private hasActiveContextUnread(): boolean {
    return !!this.companion?.data.findings.some(f => !f.read && (
      (f.kind === "chat" && this.shape !== "minimized" && this.shape !== "collapsed" && this.chat?.session?.id === f.target) ||
      (f.kind === "comment" && (!f.path || this.comments?.path === f.path)) ||
      (f.kind === "slash" && (!f.path || this.lastFile?.path === f.path))
    ));
  }

  private syncAckListeners = (): void => {
    const want = !this.disposed && this.hasReadableUnread() && typeof window !== "undefined" && typeof document !== "undefined";
    if (want === this.ackListening) return;
    this.ackListening = want;
    if (want) {
      window.addEventListener("focus", this.onAckFocus);
      document.addEventListener("visibilitychange", this.onAckVisibility);
      document.addEventListener("scroll", this.onAckScroll, { capture: true, passive: true });
    } else {
      window.removeEventListener("focus", this.onAckFocus);
      document.removeEventListener("visibilitychange", this.onAckVisibility);
      document.removeEventListener("scroll", this.onAckScroll, true);
      if (this.ackFrame != null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(this.ackFrame);
      if (this.ackFollowFrame != null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(this.ackFollowFrame);
      this.ackFrame = undefined;
      this.ackFollowFrame = undefined;
    }
  };

  private scheduleAck = (followUp = false): void => {
    if (this.disposed || !this.hasReadableUnread() || typeof requestAnimationFrame !== "function") return;
    if (typeof document === "undefined" || document.visibilityState === "hidden" || !document.hasFocus()) return;
    if (this.ackFrame != null) return;
    this.ackFrame = requestAnimationFrame(() => {
      this.ackFrame = undefined;
      if (this.disposed) return;
      this.acknowledgeVisible();
      if (followUp && this.hasActiveContextUnread() && this.ackFollowFrame == null &&
          document.visibilityState !== "hidden" && document.hasFocus()) {
        this.ackFollowFrame = requestAnimationFrame(() => {
          this.ackFollowFrame = undefined;
          if (!this.disposed) this.acknowledgeVisible();
        });
      }
    });
  };

  private acknowledgeVisible(): void {
    if (this.disposed || !this.hasReadableUnread()) return;
    if (typeof document === "undefined" || document.visibilityState === "hidden" || !document.hasFocus()) return;
    this.companion.seenWhere(f => f.kind !== "watch" && this.isSignalVisible(f));
  }

  private reconcileCommentUnread(): void {
    if (this.disposed || !this.companion || !this.comments?.path) return;
    const path = this.comments.path;
    this.companion.seenWhere(f => {
      if (f.kind !== "comment" || !f.attention || (f.path && f.path !== path)) return false;
      const thread = this.comments.threads.find(item => item.id === f.target);
      if (!thread || thread.resolvedAt != null || thread.deleted) return true;
      const msg = f.message ? thread.messages.find(item => item.id === f.message) : undefined;
      return !!msg?.editRecord && msg.editRecord.status !== "conflict";
    });
  }

  private reconcileSlashUnread(): void {
    if (this.disposed || !this.companion || !this.inline) return;
    const focused = typeof document !== "undefined" && document.visibilityState !== "hidden" && document.hasFocus();
    this.companion.seenWhere(f => {
      if (f.kind !== "slash") return false;
      const session = this.inline.sessions.get(f.target);
      if (!session) return focused && !!f.path && this.lastFile?.path === f.path;
      return session.expanded || session.phase === "compose" || session.phase === "running" ||
        session.phase === "writing" || !!session.editRecord?.reverted || (!!f.attention && session.phase === "done");
    });
  }

  private isSignalVisible(signal: Signal): boolean {
    if (signal.kind === "chat") {
      if (this.shape === "minimized" || this.shape === "collapsed" || this.chat?.session?.id !== signal.target || !signal.message) return false;
      return this.inView(`.miao-chat [data-miao-message="${CSS.escape(signal.message)}"]`);
    }
    if (signal.kind === "comment") {
      if (signal.path && this.comments?.path !== signal.path) return false;
      if (signal.message) return this.inView(`.miao-comment-message[data-miao-message="${CSS.escape(signal.message)}"]`);
      return this.inView(`[data-comment-id="${CSS.escape(signal.target)}"]`);
    }
    if (signal.kind === "slash") return this.isSlashVisible(signal.target, signal.path);
    return false;
  }

  private isSlashVisible(sessionId: string, notePath?: string): boolean {
    if (typeof document === "undefined" || document.visibilityState === "hidden" || !document.hasFocus()) return false;
    const escaped = CSS.escape(sessionId);
    if (this.inView(`[data-miao-inline="${escaped}"]`)) return true;
    if (this.inView(`[data-miao-applied="${CSS.escape("slash:" + sessionId)}"]`)) return true;
    const session = this.inline?.sessions.get(sessionId);
    const path = session?.notePath ?? notePath;
    if (!session || !path || this.lastFile?.path !== path) return false;
    const cm = (this.findEditor(path) as { cm?: import("@codemirror/view").EditorView } | undefined)?.cm;
    if (!cm?.dom?.isConnected) return false;
    const rect = cm.scrollDOM?.getBoundingClientRect?.();
    if (!rect || rect.width <= 0 || rect.height <= 0) return false;
    const pos = Math.max(0, Math.min(session.range.from, cm.state.doc.length));
    let coords: { top: number; bottom: number } | null = null;
    try { coords = cm.coordsAtPos(pos); } catch { return false; }
    if (!coords) return false;
    const top = Math.max(0, rect.top), bottom = Math.min(window.innerHeight, rect.bottom);
    return coords.top < bottom && coords.bottom > top;
  }

  private inView(selector: string) {
    if (typeof document === "undefined" || document.visibilityState === "hidden" || !document.hasFocus()) return false;
    const el = document.querySelector(selector);
    if (!el || el.closest('[aria-hidden="true"]') || !el.getClientRects().length) return false;
    const box = el.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return false;
    let top = 0, bottom = window.innerHeight;
    for (let parent = el.parentElement; parent; parent = parent.parentElement) {
      if (!parent.matches(".miao-chat-log, .miao-comment-messages, .miao-rail-scroll, .miao-comment-list, .cm-scroller, .markdown-preview-view")) continue;
      const rect = parent.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      top = Math.max(top, rect.top);
      bottom = Math.min(bottom, rect.bottom);
      if (bottom <= top) return false;
    }
    const overlap = Math.min(box.bottom, bottom) - Math.max(box.top, top);
    return overlap >= Math.min(24, box.height / 2);
  }

  private async jumpToFinding(item: Finding) {
    if (item.kind === "chat") {
      await this.chat.select(item.target);
      if (this.chat.session?.id !== item.target) throw new Error(tr("找不到原对话。", "Original chat not found."));
      await this.setShape(this.shape === "docked" ? "docked" : "expanded");
      if (item.message) return this.revealChatMessage(item.target, item.message);
      return !this.disposed && this.chat.session?.id === item.target;
    } else if (item.kind === "comment") {
      return this.openCommentLink(item.path, item.target);
    } else if (item.kind === "slash" && item.path) {
      await this.openEditLocation(item.path);
      const session = this.inline.sessions.get(item.target);
      if (session && session.notePath === item.path) {
        const receipt = this.applied.get("slash:" + item.target);
        const cm = (this.findEditor(item.path) as { cm?: import("@codemirror/view").EditorView } | undefined)?.cm;
        if (cm && receipt && !receipt.hidden) {
          const first = receiptGroups(cm.state.doc, receipt, this.applied.list(item.path))?.[0];
          if (first) { revealSlash(cm, receipt.id, first.first, true); return true; }
        }
        const editor = this.findEditor(item.path);
        if (editor) {
          const from = editor.offsetToPos(session.range.from);
          editor.scrollIntoView({ from, to: from }, true);
        }
        if (!session.quiet) this.inline.setExpanded(session.id, true);
        return !!editor || !session.quiet;
      }
    }
    return false;
  }

  private chatProps = (): ChatProps => ({
    companion: {
      board: this.companion,
      jump: item => {
        const startedMinimized = this.shape === "minimized";
        const expandIfMinimized = () => {
          if (startedMinimized && !this.disposed && this.shape === "minimized") void this.setShape("expanded").catch(this.report);
        };
        void this.jumpToFinding(item).then(found => {
          if (found) this.companion.seen(item);
          else expandIfMinimized();
        }).catch(error => { this.report(error); expandIfMinimized(); });
      },
      checkVisible: () => this.scheduleAck()
    },
    chat: this.chat, shape: this.shape, setShape: shape => void this.setShape(shape).catch(this.report),
    draft: this.chatDraft(), draftFor: this.chatDraft, peekDraft: id => this.chatDrafts.get(id) ?? (this.drafts?.has("chat:" + id) ? this.chatDraft(id) : undefined), currentNote: this.noteContext, currentNoteView: this.currentNoteView, actions: this.actions,
    openFile: this.openFile,
    runtime: this.chatRuntime,
    onNewChat: () => {
      const next = this.entryChoice("chat");
      this.chatRuntimeBinder.bind(this.chat.session?.id);
      if (!choiceEquals(this.chatRuntime.value, next)) this.chatRuntime.restore(next);
      if (this.chat.session) this.chat.rememberRuntime(next);
    }
  });
  private dropCommentDraft(key: string): void {
    const entry = this.commentDrafts.get(key);
    if (this.drafts) this.drafts.drop(entry?.stored ?? "comment:" + key);
    else entry?.draft.dispose(this.actions);
    this.commentDrafts.delete(key);
  }
  private commentDraftKey(key: string): string {
    const fresh = this.comments.draft?.key === key ? this.comments.draft : this.comments.parkedDrafts?.find(item => item.key === key);
    if (!fresh) return "comment:" + key;
    // New comment drafts get a random key each run, so store them by their anchor.
    const { target, offsetHint, quote } = fresh.anchor;
    return "comment:new:" + JSON.stringify([this.comments.path, target ?? "body", offsetHint, quote]);
  }
  private cachedCommentUI?: CommentUI;
  private commentProps = (): CommentUI => {
    const sendToAgent = this.preferences.entryAgents.comment !== "personal";
    if (this.cachedCommentUI?.sendToAgent !== sendToAgent) this.cachedCommentUI = this.createCommentUI(sendToAgent);
    return this.cachedCommentUI;
  };
  private createCommentUI = (sendToAgent: boolean): CommentUI => ({
    comments: this.comments, actions: this.actions,
    runtime: this.commentRuntime,
    sendToAgent,
    remove: async id => { await this.comments.remove(id); this.dropCommentDraft(id); },
    reveal: this.revealComment, openFile: this.openFile,
    onReverted: (id, messageId) => this.applied.remove(`comment:${id}:${messageId}`),
    quoteChat: text => {
      this.chatDraft(this.chat.session?.id).quote(text);
      void this.setShape(this.shape === "docked" ? "docked" : "expanded").catch(this.report);
    },
    peekDraft: key => this.commentDrafts.get(key)?.draft ?? (this.drafts?.has("comment:" + key) ? this.commentProps().draftFor(key) : undefined),
    draftFor: (key, initial) => {
      let entry = this.commentDrafts.get(key);
      if (!entry) {
        const draft = new Draft(initial), path = this.comments.path;
        const stored = this.drafts && this.commentDraftKey(key);
        if (stored) this.drafts!.open(stored, draft, path);
        entry = { draft, path, stored };
        this.commentDrafts.set(key, entry);
      }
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
        if (!leaf) throw new Error(tr("无法打开右侧停靠栏。", "Could not open the right sidebar."));
        if (leaf.getViewState().type !== CHAT_VIEW) await leaf.setViewState({ type: CHAT_VIEW, active: true });
        if (this.disposed || this.shape !== "docked") leaf.detach();
        else await workspace.revealLeaf(leaf);
      })().catch(error => {
        if (this.shape === "docked") { this.shape = this.lastFloating; this.refresh(); }
        throw error;
      }).finally(() => { this.dockRequest = undefined; });
      await this.dockRequest;
      if (this.hasReadableUnread()) this.scheduleAck(true);
    } else {
      this.shape = shape;
      this.lastFloating = shape;
      workspace.detachLeavesOfType(CHAT_VIEW);
      this.refresh();
      if (shape === "expanded" && this.hasReadableUnread()) this.scheduleAck(true);
    }
    this.persistShape();
  }
  private persistShape(): void {
    this.preferences.lastShape = this.shape;
    if (this.preferences.defaultShape === "remember") this.savePreferences();
  }
  private toggleChat(): void {
    void this.setShape(this.shape === "expanded" || this.shape === "docked" ? "minimized" : "expanded").catch(this.report);
  }
  private showComments(): void {
    if (this.sidebarRequest || this.disposed) return;
    const workspace = this.app.workspace;
    this.sidebarRequest = (async () => {
      const leaf = workspace.getLeavesOfType(COMMENT_VIEW)[0] ?? workspace.getRightLeaf(false);
      if (!leaf) throw new Error(tr("无法打开历史评论侧栏。", "Could not open the comment history sidebar."));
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
    onWidthChange: () => this.syncCommentViews(),
    avoidChat: () => this.avoidFloatingChat(),
    writeAlong: (_view, anchor) => {
      const view = this.commentView();
      if (!view || view.getMode() === "preview") return;
      const editor = view.editor;
      const from = editor.offsetToPos(anchor.from ?? editor.posToOffset(editor.getCursor("from")));
      const to = editor.offsetToPos(anchor.to ?? editor.posToOffset(editor.getCursor("to")));
      editor.setSelection(from, to);
      this.openInlineAi(editor, view);
    },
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
    if (!anchor) { new Notice(tr("请先选中一段笔记正文。", "Select some text in the note first.")); return; }
    if (view) {
      this.lastCommentView = view;
      if (view.file?.path !== this.comments.path) this.syncFile(view.file);
    }
    const armed = this.comments.rebindArmed;
    if (armed) { void this.comments.rebind(armed, anchor).catch(this.report); return; }
    this.comments.startDraft(anchor);
    this.avoidFloatingChat();
    const editorEl = view?.contentEl.querySelector<HTMLElement>(".cm-editor");
    if (editorEl) focusEditorDraft(editorEl);
  }
  private async openCommentLink(notePath?: string, id?: string): Promise<boolean> {
    if (!notePath || !id) return false;
    const file = this.app.vault.getAbstractFileByPath(notePath);
    if (!(file instanceof TFile)) { new Notice(tr("找不到这条评论所在的笔记。", "Could not find the note containing this comment.")); return false; }
    await this.app.workspace.getLeaf(false).openFile(file);
    await this.comments.open(file.path);
    const thread = this.comments.threads.find(item => item.id === id);
    if (!thread) { new Notice(tr("找不到这条评论，它可能已被删除。", "Comment not found. It may have been deleted.")); return false; }
    const source = await this.comments.read(file.path);
    if (this.comments.path !== file.path) return false;
    this.comments.updateSource(source);
    if (this.comments.isHistorical(thread)) {
      this.showComments();
      await this.sidebarRequest;
      const panel = this.app.workspace.getLeavesOfType(COMMENT_VIEW)[0]?.view.containerEl;
      const card = panel?.querySelector<HTMLElement>(`[data-comment-id="${CSS.escape(id)}"]`);
      if (card) {
        card.scrollIntoView({ block: "center" });
        card.querySelector("button")?.focus({ preventScroll: true });
      }
      return !!card;
    }
    return this.revealComment(id);
  }
}

import { Miao } from "../src/ui/miao";
import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { EditorState } from "@codemirror/state";
import { EditorView, drawSelection, keymap, lineNumbers } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { defaultHighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { markdown } from "@codemirror/lang-markdown";
import { Comments, type NoteAccess, type DocExecutor } from "../src/core/comments";
import { VaultChat } from "../src/core/vaultChatRunner";
import { makeAnchor, resolveAnchor } from "../src/core/anchorEngine";
import { noteTitle, titleRenamePath } from "../src/core/noteTitle";
import { errorText, message, uid, type ChatSession, type FileChange, type NoteComments, type Shape } from "../src/core/types";
import { runTurn, type TurnExecutor } from "../src/runtime/runTurn";
import { commentEditorExtension, revealEditorComment } from "../src/editor/floatingCommentLayer";
import { CommentsPanel, type CommentUI } from "../src/ui/comments";
import { ChatView, type ChatProps } from "../src/ui/chat";
import { FloatingChat, type FloatingGeometry } from "../src/ui/floatingChat";
import { RuntimeSelection, PI_EFFORTS } from "../src/runtime/runtimeSelection";
import { minimalEdit } from "../src/core/lineDiff";
import type { VaultUndoAccess } from "../src/core/vaultUndo";
import { Draft, Icon, type UIActions } from "../src/ui/shared";
import { vaultNoteSource } from "../src/ui/noteMention";
const home = "工作笔记/交付手册.md";
const actionNote = "工作笔记/行动项.md";
const notes = new Map([
  [home, [
    "# 交付手册", "", "> 把交付从一次性动作变成可以重复的流程。", "",
    "## 01 交付前", "", "先把本周的主要改动写清楚。", "在发布前确认所有依赖项的版本和负责人。", "",
    "## 02 验收", "", "按照场景验证，再把证据集中记录。", "一次验收只对应一个版本，保留原始输出与截图。", "",
    "## 03 发布后", "", "把没有完成的事项放进 [[行动项]]。", "", "- 记录用户体验上的变化", "- 标出本轮暂未覆盖的场景", ""
  ].join("\n")],
  [actionNote, "# 行动项\n\n- 核对变更清单\n- 跟进回归与反馈\n"],
  ["参考/发布说明.md", "# 发布说明\n\n纳入变更范围、验证证据和回退路径。\n"]
]);
const chats = new Map<string, ChatSession>();
const sidecars = new Map<string, NoteComments>();
for (const [quote, text] of [
  ["先把本周的主要改动写清楚。", "这句可以更具体一些，比如指出读者应该对照哪个版本。"],
  ["按照场景验证，再把证据集中记录。", "想补一条例子，说明真正的验收证据长什么样。"]
] as const) {
  const source = notes.get(home)!;
  const from = source.indexOf(quote);
  const anchor = makeAnchor(source, { from, to: from + quote.length })!;
  const folder = sidecars.get(home) ?? { id: "example-note", threads: [] };
  folder.threads.push({ id: uid(), anchor, messages: [message("user", text)] });
  sidecars.set(home, folder);
}
function pause(signal: AbortSignal, ms = 410): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => { clearTimeout(timer); reject(new DOMException("已停止", "AbortError")); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
    if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
  });
}
function mock(onChange?: (file: FileChange, content: string) => void, title = false): TurnExecutor {
  return async ({ signal, sessionId }, observer) => {
    observer.session(sessionId ?? "preview-" + uid());
    await pause(signal, 210);
    observer.event({ type: "thinking", delta: "先对照手册里的验收规则。" });
    observer.event({ type: "text", delta: onChange ? "我先看一下 **交付手册**。" : "我先核对选区和上下文。" });
    observer.event({ type: "tool-start", id: "read", name: "read", summary: onChange ? home : "context.json", target: onChange ? home : "context.json" });
    await pause(signal);
    observer.event({ type: "tool-end", id: "read", summary: "已读取", failed: false, durationMs: 410 });
    const line = "- 附上当前版本的实测证据\n";
    const before = notes.get(actionNote) ?? "";
    const after = before.includes(line) ? before : before + line;
    const target = onChange ? actionNote : title ? "title.txt" : "target.md";
    observer.event({ type: "tool-start", id: "edit", name: onChange ? "write" : "edit", summary: target,
      target, ...(onChange ? { mutation: { content: after } } : {}) });
    await pause(signal);
    if (before !== after) onChange?.({ path: actionNote, kind: "modify" }, after);
    observer.event({ type: "tool-end", id: "edit", summary: before === after && onChange ? "无需变更" : "1 处变更", failed: false, durationMs: 410 });
    observer.event({ type: "text", delta: onChange ? "已在「行动项」里补充一条验收任务。" : title ? "我改了顶部笔记标题，正文保持不变。" : "我写了一版更具体的表述。" });
    await pause(signal, 200);
    observer.event({ type: "text", delta: onChange ? "\n\n点 [[行动项]] 可跳转，也可以撤销这轮写入。" : "\n\n没冲突就会原地写回，改动可以在这条评论里撤销。" });
    observer.event({ type: "completed" });
  };
}
const drafts = new Map<string, Draft>();
const chatDraft = new Draft();
const geometry: FloatingGeometry = {};
const models = [
  ...["deepseek-v4.1-flash", "deepseek-v4.1-pro", "qwen3-coder", "ark-code-latest", "kimi-k2.6", "glm-5.4"].map(id => ({ id, name: id, provider: "ark", efforts: PI_EFFORTS })),
  ...["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6-luna"].map(id => ({ id, name: id, provider: "openai", efforts: PI_EFFORTS })),
  ...["gemini-3.5-flash", "gemini-3.5-pro"].map(id => ({ id, name: id, provider: "google", efforts: PI_EFFORTS })),
  { id: "fast-text", name: "fast-text", provider: "local", efforts: [] }
];
const previewCatalog = async (refresh: boolean) => {
  if (refresh) await pause(new AbortController().signal, 280);
  return { models, defaultEfforts: PI_EFFORTS };
};
const runtime = new RuntimeSelection({
  pi: previewCatalog, claude: previewCatalog, codex: previewCatalog,
  agy: async () => ({ models: [{ id: "preview", name: "模拟模型", efforts: [] }], defaultEfforts: [] }),
  opencode: previewCatalog
}, { agent: "pi", model: "", thinking: "" }, () => {});
const attachmentUrls = new Map<string, string>();
function Preview() {
  const [path, setPath] = useState(home);
  const [shape, setShape] = useState<Shape>("collapsed");
  const [sidebar, setSidebar] = useState<"comments" | "chat">("comments");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [dark, setDark] = useState(false);
  const sendToAgent = true;
  const [notice, setNotice] = useState("");
  const noticeTimer = useRef<number>();
  const editorHost = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView>();
  const inlineTitle = useRef<HTMLDivElement>();
  const current = useRef(home);
  const actions = useRef<UIActions>({
    attach: async file => {
      const path = "attachments/" + uid();
      attachmentUrls.set(path, URL.createObjectURL(file));
      return { path, name: file.name || "粘贴图片.png" };
    },
    preview: path => attachmentUrls.get(path),
    remove: async path => { const url = attachmentUrls.get(path); if (url) URL.revokeObjectURL(url); attachmentUrls.delete(path); },
    notes: vaultNoteSource({ vault: { getMarkdownFiles: () => [...notes.keys()].map(path => ({ path })) } }),
    openLink: link => { const path = [...notes.keys()].find(name => name === link || name.split("/").at(-1)?.replace(/\.md$/, "") === link); if (path) openFile(path); },
    report: error => {
      setNotice(errorText(error)); window.clearTimeout(noticeTimer.current);
      noticeTimer.current = window.setTimeout(() => setNotice(""), 3800);
    }
  }).current;
  const executor: DocExecutor = async ({ note, base, request, thread, onLive }) => {
    const title = thread.anchor.target === "title";
    const result = await runTurn(mock(undefined, title), request, (segments, text) => onLive({ segments, text }));
    if (result.status !== "done") return result;
    if (title) return { ...result, proposedTitle: note.title + "（修订）" };
    const range = resolveAnchor(thread.anchor, base).range;
    if (!range) return result;
    const text = base.slice(range.from, range.to);
    const rewritten = text.replace(/[。.!?？!！\s]+$/, "") + "，并附上可复查的版本号和验证证据。";
    return { ...result, proposed: base.slice(0, range.from) + rewritten + base.slice(range.to) };
  };
  const noteAccess: VaultUndoAccess & NoteAccess = {
    read: async path => current.current === path && editor.current ? editor.current.state.doc.toString() : notes.get(path) ?? "",
    readTitle: async path => noteTitle(path),
    renameTitle: async (path, before, after) => {
      const next = titleRenamePath(path, before, after), text = notes.get(path);
      if (text == null || notes.has(next)) throw new Error("同名笔记已存在或原笔记已移动。");
      notes.set(next, text);
      notes.delete(path);
      if (current.current === path) {
        current.current = next;
        if (inlineTitle.current) inlineTitle.current.textContent = after;
        setPath(next);
      }
      return next;
    },
    update: async (path, transform) => {
      const before = notes.get(path) ?? "", after = transform(before);
      if (after === before) return;
      if (current.current === path && editor.current) {
        const edit = minimalEdit(before, after);
        editor.current.dispatch({ changes: { from: edit.from, to: edit.to, insert: edit.text }, userEvent: "input" });
      } else notes.set(path, after);
    },
    snapshot: async () => new Map(notes),
    disk: async path => notes.get(path) ?? null,
    resolveTarget: path => path,
    removeCreated: async (path, expected) => { if (notes.get(path) !== expected) throw new Error("正文已改变"); notes.delete(path); }
  };
  const [comments] = useState(() => new Comments({
    get: async path => structuredClone(sidecars.get(path)),
    save: async (path, threads) => { sidecars.set(path, structuredClone({ id: sidecars.get(path)?.id ?? uid(), threads })); },
    rename: async (from, to) => {
      const saved = sidecars.get(from);
      if (saved) { sidecars.delete(from); sidecars.set(to, saved); }
    }, delete: async () => []
  }, noteAccess, executor, actions.remove, actions.report));
  const [chat] = useState(() => {
    const instance = new VaultChat({
      list: async () => [...chats.values()].map(({ id, title, updatedAt }) => ({ id, title, updatedAt })),
      get: async id => structuredClone(chats.get(id)),
      save: async session => { chats.set(session.id, structuredClone(session)); },
      delete: async id => { chats.delete(id); return []; }
    }, mock((change, content) => {
      void noteAccess.update(change.path, () => content);
      instance.fileChanged(change);
    }), actions.remove, actions.report, noteAccess);
    return instance;
  });
  const commentUI = (): CommentUI => ({
    comments, actions, runtime, sendToAgent,
    remove: async id => { await comments.remove(id); drafts.get(id)?.dispose(actions); drafts.delete(id); },
    quoteChat: text => { chatDraft.quote(text); switchShape("expanded"); },
    reveal: id => { if (editor.current) revealEditorComment(editor.current.dom, id); },
    draftFor: (key, initial) => {
      const draft = drafts.get(key) ?? new Draft(initial);
      drafts.set(key, draft);
      return draft;
    }
  });
  const showComments = () => { setSidebar("comments"); setSidebarOpen(true); };
  const switchShape = (next: Shape) => {
    setShape(next);
    if (next === "docked") { setSidebar("chat"); setSidebarOpen(true); }
    else if (sidebar === "chat") { setSidebar("comments"); setSidebarOpen(false); }
  };
  const chatProps: ChatProps = {
    chat, shape, setShape: switchShape, draft: chatDraft, actions, runtime,
    currentNote: () => ({ path: current.current, title: current.current.split("/").at(-1) ?? current.current, metadata: { tags: ["#交付"], links: ["行动项"] } }),
    openFile: file => openFile(file)
  };
  const extension = useRef(commentEditorExtension({ ui: commentUI, path: () => current.current, wideThreshold: () => 860,
    avoidChat: () => setShape(shape => shape === "expanded" || shape === "collapsed" ? "minimized" : shape),
    bottomReserve: bounds => {
      const rect = editorHost.current?.ownerDocument.querySelector(".miao-float")?.getBoundingClientRect();
      return rect && rect.right > bounds.right - 310 && rect.left < bounds.right ? Math.max(0, Math.ceil(bounds.bottom - rect.top) + 10) : 0;
    } })).current;
  function state(text: string): EditorState {
    return EditorState.create({ doc: text, extensions: [
      lineNumbers(), markdown(), drawSelection(), history(), keymap.of([...defaultKeymap, ...historyKeymap]), syntaxHighlighting(defaultHighlightStyle),
      EditorView.lineWrapping, extension,
      EditorView.updateListener.of(update => {
        if (update.docChanged) {
          notes.set(current.current, update.state.doc.toString());
          comments.contentsEdited();
        }
      })
    ] });
  }
  function openFile(file: string) {
    if (!notes.has(file) || file === current.current) return;
    current.current = file;
    setPath(file);
    editor.current?.setState(state(notes.get(file)!));
    if (inlineTitle.current) inlineTitle.current.textContent = noteTitle(file);
    void comments.open(file).catch(actions.report);
  }
  useEffect(() => {
    if (!editorHost.current) return;
    const view = new EditorView({ state: state(notes.get(home)!), parent: editorHost.current });
    editor.current = view;
    const title = document.createElement("div");
    title.className = "inline-title";
    title.contentEditable = "true";
    title.setAttribute("aria-label", "笔记标题");
    title.textContent = noteTitle(home);
    view.scrollDOM.prepend(title);
    inlineTitle.current = title;
    void comments.open(home).then(() => {
      if (comments.path === home && comments.threads[0]) comments.select(comments.threads[0].id);
    }).catch(actions.report);
    void chat.init().catch(actions.report);
    void runtime.load();
    return () => { view.destroy(); comments.dispose(); chat.dispose(); };
  }, []);
  useEffect(() => { document.documentElement.dataset.theme = dark ? "dark" : "light"; }, [dark]);
  return <main class="preview">
    <header class="preview-bar">
      <div class="preview-brand"><Miao state="idle" /><strong>Miao</strong><small>交互验收 · MOCK PI</small></div>
      <button class="preview-control" type="button" onClick={() => {
        switchShape("expanded");
        chat.send("把验收行动项补到行动项笔记。", [], chatProps.currentNote(), runtime.value);
      }}><Icon name="send" size={13} />模拟 Vault 对话</button>
      <button class="preview-control" type="button" aria-pressed={sidebarOpen && sidebar === "comments"}
        onClick={() => { if (sidebarOpen && sidebar === "comments") setSidebarOpen(false); else showComments(); }}>历史评论</button>
      <button class="preview-control" type="button" aria-pressed={shape === "docked"} onClick={() => switchShape(shape === "docked" ? "expanded" : "docked")}>
        <Icon name="panel" size={13} />{shape === "docked" ? "切回悬浮窗" : "停靠 Vault Agent"}</button>
      <button class="preview-control" type="button" onClick={() => setDark(!dark)}>{dark ? "切换浅色" : "切换深色"}</button>
    </header>
    <div class="preview-workspace">
      <nav class="preview-tree" aria-label="笔记树"><span class="preview-kicker">WORKSPACE</span><h3>知识库</h3><small>三篇笔记 · 本地预览</small>
        {[...notes.keys()].map(file => <button key={file} type="button" class={file === path ? "active" : ""} aria-label={file}
          onClick={() => openFile(file)}><Icon name="file" size={15} /><span>{file.split("/").at(-1)}</span></button>)}</nav>
      <section class="preview-paper"><div class="preview-breadcrumb"><Icon name="file" size={13} />{path}</div><div class="preview-editor" ref={editorHost} />
        <div class="preview-bottom"><strong>操作提示</strong><span>划选顶部标题或正文 → 评论 → 让 Pi 改写 → 回到修改处或撤销</span></div></section>
      {sidebarOpen && <aside class="preview-sidebar miao-docked-view">
        {sidebar === "chat" ? <ChatView {...chatProps} shape="docked" /> : <CommentsPanel ui={commentUI()} />}
      </aside>}
      <div class="miao-float-host"><FloatingChat {...chatProps} geometry={geometry} /></div>
    </div>
    {notice && <div class="preview-notice" role="alert">{notice}</div>}
  </main>;
}
render(<Preview />, document.getElementById("app")!);

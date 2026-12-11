import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { EditorState } from "@codemirror/state";
import { EditorView, drawSelection, keymap, lineNumbers } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { defaultHighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { markdown } from "@codemirror/lang-markdown";
import { Comments, type DocExecutor } from "../src/core/comments";
import { VaultChat } from "../src/core/vaultChatRunner";
import { makeAnchor, resolveAnchor } from "../src/core/anchorEngine";
import { errorText, message, uid, type ChatSession, type CommentThread, type FileChange, type NoteComments, type Shape } from "../src/core/types";
import { runTurn, type TurnExecutor } from "../src/runtime/runTurn";
import { commentEditorExtension } from "../src/editor/floatingCommentLayer";
import { CommentsPanel, type CommentUI } from "../src/ui/comments";
import { ChatView, type ChatProps } from "../src/ui/chat";
import { FloatingChat, type FloatingGeometry } from "../src/ui/floatingChat";
import { DiffReview } from "../src/ui/diffReview";
import { Draft, Icon, type UIActions } from "../src/ui/shared";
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
function mock(onChange?: (file: FileChange) => void): TurnExecutor {
  return async ({ signal, sessionId }, observer) => {
    observer.session(sessionId ?? "preview-" + uid());
    await pause(signal, 210);
    observer.event({ type: "text", delta: onChange ? "我先看一下交付手册。" : "我先检查选区和上下文。" });
    observer.event({ type: "tool-start", id: "read", name: "read", summary: onChange ? home : "context.json" });
    await pause(signal);
    observer.event({ type: "tool-end", id: "read", summary: "已读取", failed: false, durationMs: 410 });
    observer.event({ type: "tool-start", id: "edit", name: "edit", summary: onChange ? actionNote : "target.md" });
    await pause(signal);
    observer.event({ type: "tool-end", id: "edit", summary: "1 处变更", failed: false, durationMs: 410 });
    onChange?.({ path: actionNote, kind: "modify" });
    observer.event({ type: "text", delta: onChange ? "已在「行动项」里补充一条验收任务。" : "我写了一版更具体的表述。" });
    await pause(signal, 200);
    observer.event({ type: "text", delta: onChange ? "点下方文件就能跳转。" : "你可以先看 Diff，再决定是否应用。" });
    observer.event({ type: "completed" });
  };
}
const drafts = new Map<string, Draft>();
const chatDraft = new Draft();
const geometry: FloatingGeometry = {};
function Preview() {
  const [path, setPath] = useState(home);
  const [shape, setShape] = useState<Shape>("collapsed");
  const [sidebar, setSidebar] = useState<"comments" | "chat">("comments");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [dark, setDark] = useState(false);
  const [review, setReview] = useState<{ thread: CommentThread; source: string; path: string }>();
  const [notice, setNotice] = useState("");
  const noticeTimer = useRef<number>();
  const editorHost = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView>();
  const current = useRef(home);
  const actions = useRef<UIActions>({
    attach: async file => ({ path: "attachments/" + uid(), name: file.name || "粘贴图片.png" }),
    remove: async () => {},
    report: error => {
      setNotice(errorText(error)); window.clearTimeout(noticeTimer.current);
      noticeTimer.current = window.setTimeout(() => setNotice(""), 3800);
    }
  }).current;
  const executor: DocExecutor = async ({ base, request, thread, onLive }) => {
    const result = await runTurn(mock(), request, thread.messages.slice(0, -1), (segments, text) => onLive({ segments, text }));
    const range = resolveAnchor(thread.anchor, base).range;
    if (result.status !== "done" || !range) return result;
    const text = base.slice(range.from, range.to);
    const rewritten = text.replace(/[。.!?？!！\s]+$/, "") + "，并附上可复查的版本号和验证证据。";
    return { ...result, proposed: base.slice(0, range.from) + rewritten + base.slice(range.to) };
  };
  const [comments] = useState(() => new Comments({
    get: async path => structuredClone(sidecars.get(path)),
    save: async (path, threads) => { sidecars.set(path, structuredClone({ id: sidecars.get(path)?.id ?? uid(), threads })); },
    rename: async () => {}, delete: async () => []
  }, {
    read: async path => current.current === path && editor.current ? editor.current.state.doc.toString() : notes.get(path) ?? "",
    replace: (path, expected, edit) => {
      if (current.current !== path || !editor.current || editor.current.state.doc.toString() !== expected) return false;
      editor.current.dispatch({ changes: { from: edit.from, to: edit.to, insert: edit.text }, userEvent: "input" });
      return true;
    }
  }, executor, actions.remove, actions.report));
  const [chat] = useState(() => {
    const instance = new VaultChat({
      list: async () => [...chats.values()].map(({ id, title, updatedAt }) => ({ id, title, updatedAt })),
      get: async id => structuredClone(chats.get(id)),
      save: async session => { chats.set(session.id, structuredClone(session)); },
      delete: async id => { chats.delete(id); return []; }
    }, mock(change => {
      const line = "- 附上当前版本的实测证据\n";
      if (!notes.get(actionNote)?.includes(line)) {
        if (current.current === actionNote && editor.current) editor.current.dispatch({ changes: { from: editor.current.state.doc.length, insert: line } });
        else notes.set(actionNote, (notes.get(actionNote) ?? "") + line);
      }
      instance.fileChanged(change);
    }), actions.remove, actions.report);
    return instance;
  });
  const commentUI = (): CommentUI => ({
    comments, piState: "ready", actions, review: (thread, source) => setReview({ thread: { ...thread }, source, path: current.current }),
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
    chat, shape, setShape: switchShape, draft: chatDraft, actions, piState: "ready",
    currentNote: () => ({ path: current.current, title: current.current.split("/").at(-1) ?? current.current, metadata: { tags: ["#交付"], links: ["行动项"] } }),
    openFile: file => openFile(file)
  };
  const extension = useRef(commentEditorExtension({ ui: commentUI, path: () => current.current, wideThreshold: () => 960, showSidebar: showComments })).current;
  function state(text: string): EditorState {
    return EditorState.create({ doc: text, extensions: [
      lineNumbers(), markdown(), drawSelection(), history(), keymap.of([...defaultKeymap, ...historyKeymap]), syntaxHighlighting(defaultHighlightStyle),
      EditorView.lineWrapping, extension, EditorView.contentAttributes.of({ "aria-label": "Markdown 笔记编辑器" }),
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
    setReview(undefined);
    editor.current?.setState(state(notes.get(file)!));
    void comments.open(file).catch(actions.report);
  }
  useEffect(() => {
    if (!editorHost.current) return;
    const view = new EditorView({ state: state(notes.get(home)!), parent: editorHost.current });
    editor.current = view;
    void comments.open(home).catch(actions.report);
    void chat.init().catch(actions.report);
    return () => { view.destroy(); comments.dispose(); chat.dispose(); };
  }, []);
  useEffect(() => { document.documentElement.dataset.theme = dark ? "dark" : "light"; }, [dark]);
  useEffect(() => {
    if (!review) return;
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setReview(undefined); };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [review]);
  return <main class="preview">
    <header class="preview-bar">
      <div class="preview-brand"><Icon name="pi" size={19} /><strong>MiaoObsidian</strong><small>交互验收 · MOCK PI</small></div>
      <button class="preview-control" type="button" onClick={() => {
        switchShape("expanded");
        chat.send("把验收行动项补到行动项笔记。", [], chatProps.currentNote());
      }}><Icon name="send" size={13} />模拟 Vault 对话</button>
      <button class="preview-control" type="button" aria-pressed={sidebarOpen && sidebar === "comments"}
        onClick={() => { if (sidebarOpen && sidebar === "comments") setSidebarOpen(false); else showComments(); }}>笔记评论</button>
      <button class="preview-control" type="button" aria-pressed={shape === "docked"} onClick={() => switchShape(shape === "docked" ? "expanded" : "docked")}>
        <Icon name="panel" size={13} />{shape === "docked" ? "切回悬浮窗" : "停靠 Vault Agent"}</button>
      <button class="preview-control" type="button" onClick={() => setDark(!dark)}>{dark ? "切换浅色" : "切换深色"}</button>
    </header>
    <div class="preview-workspace">
      <nav class="preview-tree" aria-label="笔记树"><span class="preview-kicker">WORKSPACE</span><h3>知识库</h3><small>三篇笔记 · 本地预览</small>
        {[...notes.keys()].map(file => <button key={file} type="button" class={file === path ? "active" : ""} aria-label={file}
          onClick={() => openFile(file)}><Icon name="file" size={15} /><span>{file.split("/").at(-1)}</span></button>)}</nav>
      <section class="preview-paper"><div class="preview-breadcrumb"><Icon name="file" size={13} />{path}</div><div class="preview-editor" ref={editorHost} />
        <div class="preview-bottom"><strong>操作提示</strong><span>划选正文 → 添加评论或问 Pi → 查看 Diff → 应用修改</span></div></section>
      {sidebarOpen && <aside class="preview-sidebar miao-docked-view">
        {sidebar === "chat" ? <ChatView {...chatProps} shape="docked" /> : <CommentsPanel ui={commentUI()} />}
      </aside>}
      <div class="miao-float-host"><FloatingChat {...chatProps} geometry={geometry} /></div>
    </div>
    {review && <div class="preview-modal" role="dialog" aria-modal="true"><div>
      <DiffReview {...review} close={() => setReview(undefined)} action={choice => {
        if (review.path !== current.current) return;
        void comments.disposition(review.thread.id, choice, review.source, review.thread.proposal).then(() => setReview(undefined), actions.report);
      }} copy={value => void navigator.clipboard.writeText(value).catch(actions.report)} />
    </div></div>}
    {notice && <div class="preview-notice" role="alert">{notice}</div>}
  </main>;
}
render(<Preview />, document.getElementById("app")!);

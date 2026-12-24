import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { remainingChecks, type Companion, type Finding, type Watch } from "../core/companion";
import { errorText } from "../core/types";
import { AGENT_DISPLAY, effortLabel } from "../runtime/runtimeSelection";
import { MenuItem } from "./popover";
import { commentWhen } from "./reply";
import type { OpenFile } from "./reply";
import type { UIActions } from "./shared";

function noteTitle(path: string) {
  const base = path.split("/").at(-1) ?? path;
  return "《" + base.replace(/\.md$/i, "") + "》";
}

function untilLabel(expires: number) {
  const date = new Date(expires);
  return (date.getMonth() + 1) + "/" + date.getDate();
}

function watchLine(w: Watch) {
  const left = remainingChecks(w);
  const until = untilLabel(w.expires);
  const pace = w.trigger === "once" ? "看过一次就停" :
    w.trigger === "daily" ? "每 " + (w.intervalHours ?? 24) + " 小时留意" : "改动后留意";
  return noteTitle(w.paths[0] ?? "") + " · " + pace + " · 还剩 " + left + " 次（至 " + until + "）";
}

function watchDetail(w: Watch) {
  return [AGENT_DISPLAY[w.runtime.agent], w.runtime.model || "默认模型",
    w.runtime.thinking && effortLabel(w.runtime.thinking)].filter(Boolean).join(" · ");
}

function FollowResult({ text, source, actions }: { text: string; source: string; actions?: UIActions }) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    el.textContent = text;
    if (!actions?.markdown) return;
    return actions.markdown(text, el, source);
  }, [text, source, actions]);
  return <div class="miao-follow-result miao-markdown" ref={host} />;
}

function WatchLine({ board, w, open, focusFinding, jump, openFile, actions }: {
  board: Companion; w: Watch; open?: boolean; focusFinding?: string;
  jump: (f: Finding) => void; openFile?: OpenFile; actions?: UIActions;
}) {
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState(false);
  const done = !w.running && (w.used >= w.limit || w.expires <= Date.now());
  const state = done ? "已结束" : w.paused ? "先停一停" : w.running ? "正在看" : "留意中";
  const reports = board.data.findings.filter(f => f.kind === "watch" && f.target === w.id);
  const opened = useRef<string>();
  useEffect(() => {
    if (!focusFinding || opened.current === focusFinding) return;
    const hit = reports.find(f => f.id === focusFinding && !f.read);
    if (hit) {
      opened.current = focusFinding;
      board.seen(hit);
    }
  }, [focusFinding, board, reports]);
  return <details class="miao-follow-line" open={open || undefined}>
    <summary title={watchDetail(w)}>
      <span class="miao-follow-title">{w.paths.map(noteTitle).join(" · ")} · {state}</span>
      <span class="miao-follow-meta">{watchLine(w)}</span>
    </summary>
    <div class="miao-follow-question">{w.question}</div>
    {w.reason && !reports.length && <div>{w.reason}</div>}
    {reports.map(f => <details key={f.id} class="miao-follow-report" open={focusFinding === f.id || !f.read || undefined}
      onToggle={e => { if (e.currentTarget.open) board.seen(f); }}>
      <summary>{f.read ? "看过的跟进" : "新的跟进"} · {commentWhen(f.at)}</summary>
      {f.text && <FollowResult text={f.text} source={f.path ?? w.paths[0] ?? ""} actions={actions} />}
      <div class="miao-follow-links">
        {(f.path || w.paths[0]) && openFile && <button type="button" onClick={() => openFile(f.path ?? w.paths[0]!)}>打开笔记</button>}
        {(f.kind === "chat" || f.kind === "comment" || w.origin) &&
          <button type="button" onClick={() => jump(w.origin ? { ...f, kind: w.origin.kind, target: w.origin.target } : f)}>回到对话</button>}
      </div>
    </details>)}
    <div class="miao-follow-actions">
      {!done && !w.invalid && <button type="button" onClick={() => {
        try { setError(""); if (w.paused) board.resume(w); else board.pause(w); }
        catch (e) { setError(errorText(e)); }
      }}>{w.paused ? "继续留意" : "先暂停"}</button>}
      {reports.length && confirm ? <>
        <button type="button" onClick={() => board.cancel(w)}>确认删除</button>
        <button type="button" onClick={() => setConfirm(false)}>取消</button>
      </> : <button type="button" onClick={() => reports.length ? setConfirm(true) : board.cancel(w)}>
        {reports.length ? "删除记录" : done ? "收起" : "停止留意"}
      </button>}
    </div>
    {error && <div role="alert">{error}</div>}
  </details>;
}

export function CompanionPanel({ board, jump, focusWatch, openFile, actions }: {
  board: Companion; jump: (f: Finding) => void;
  focusWatch?: { watchId: string; findingId?: string };
  openFile?: OpenFile; actions?: UIActions;
}) {
  const unread = board.unread.filter(f => f.kind !== "watch");
  const watchUnread = board.unread.some(f => f.kind === "watch");
  return <div class="miao-companion-panel">
    {!!unread.length && <details class="miao-follow-line" open>
      <summary>未读动态 · {unread.length}</summary>
      {unread.map(f => <MenuItem key={f.id} text={f.title} subtext={f.path} onClick={() => jump(f)} />)}
      <button type="button" onClick={() => board.markRepliesRead()}>都看过了</button>
    </details>}
    {!!board.data.watches.length && <details class="miao-follow-line" open={!!focusWatch || watchUnread || undefined}>
      <summary>正在留意{watchUnread ? " · 有新消息" : ""}</summary>
      {board.data.watches.map(w => <WatchLine board={board} w={w} key={w.id}
        open={focusWatch?.watchId === w.id} focusFinding={focusWatch?.watchId === w.id ? focusWatch.findingId : undefined}
        jump={jump} openFile={openFile} actions={actions} />)}
    </details>}
    {!unread.length && !board.data.watches.length && <p class="miao-follow-empty">我在这儿。有需要留意的笔记，跟我说一声就好。</p>}
  </div>;
}

export function FollowMenu(props: {
  board: Companion; jump: (f: Finding) => void;
  focusWatch?: { watchId: string; findingId?: string };
  openFile?: OpenFile; actions?: UIActions;
}) {
  return <CompanionPanel {...props} />;
}

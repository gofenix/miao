import { tr } from "../i18n";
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
  const title = base.replace(/\.md$/i, "");
  return tr(`《${title}》`, `“${title}”`);
}

function untilLabel(expires: number) {
  const date = new Date(expires);
  return (date.getMonth() + 1) + "/" + date.getDate();
}

function watchLine(w: Watch) {
  const left = remainingChecks(w);
  const until = untilLabel(w.expires);
  const hours = w.intervalHours ?? 24;
  const pace = w.trigger === "once" ? tr("看过一次就停", "Check once") :
    w.trigger === "daily" ? tr(`每 ${hours} 小时留意`, hours === 1 ? "Hourly" : `Every ${hours} hours`) : tr("改动后留意", "Check after edits");
  return noteTitle(w.paths[0] ?? "") + " · " + pace + tr(` · 还剩 ${left} 次（至 ${until}）`, ` · ${left} left (until ${until})`);
}

function watchDetail(w: Watch) {
  return [AGENT_DISPLAY[w.runtime.agent], w.runtime.model || tr("默认模型", "Default model"),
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
  const state = done ? tr("已结束", "Ended") : w.paused ? tr("先停一停", "Paused") : w.running ? tr("正在看", "Checking") : tr("留意中", "Watching");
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
      <summary>{f.read ? tr("看过的跟进", "Read follow-up") : tr("新的跟进", "New follow-up")} · {commentWhen(f.at)}</summary>
      {f.text && <FollowResult text={f.text} source={f.path ?? w.paths[0] ?? ""} actions={actions} />}
      <div class="miao-follow-links">
        {(f.path || w.paths[0]) && openFile && <button type="button" onClick={() => openFile(f.path ?? w.paths[0]!)}>{tr("打开笔记", "Open note")}</button>}
        {(f.kind === "chat" || f.kind === "comment" || w.origin) &&
          <button type="button" onClick={() => jump(w.origin ? { ...f, kind: w.origin.kind, target: w.origin.target } : f)}>{tr("回到对话", "Back to chat")}</button>}
      </div>
    </details>)}
    <div class="miao-follow-actions">
      {!done && !w.invalid && <button type="button" onClick={() => {
        try { setError(""); if (w.paused) board.resume(w); else board.pause(w); }
        catch (e) { setError(errorText(e)); }
      }}>{w.paused ? tr("继续留意", "Resume") : tr("先暂停", "Pause")}</button>}
      {reports.length && confirm ? <>
        <button type="button" onClick={() => board.cancel(w)}>{tr("确认删除", "Confirm deletion")}</button>
        <button type="button" onClick={() => setConfirm(false)}>{tr("取消", "Cancel")}</button>
      </> : <button type="button" onClick={() => reports.length ? setConfirm(true) : board.cancel(w)}>
        {reports.length ? tr("删除记录", "Delete history") : done ? tr("收起", "Collapse") : tr("停止留意", "Stop watching")}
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
      <summary>{tr("未读动态 · ", "Unread · ")}{unread.length}</summary>
      {unread.map(f => <MenuItem key={f.id} text={f.title} subtext={f.path} onClick={() => jump(f)} />)}
      <button type="button" onClick={() => board.markRepliesRead()}>{tr("都看过了", "Mark all as read")}</button>
    </details>}
    {!!board.data.watches.length && <details class="miao-follow-line" open={!!focusWatch || watchUnread || undefined}>
      <summary>{tr("正在留意", "Watching")}{watchUnread ? tr(" · 有新消息", " · New activity") : ""}</summary>
      {board.data.watches.map(w => <WatchLine board={board} w={w} key={w.id}
        open={focusWatch?.watchId === w.id} focusFinding={focusWatch?.watchId === w.id ? focusWatch.findingId : undefined}
        jump={jump} openFile={openFile} actions={actions} />)}
    </details>}
    {!unread.length && !board.data.watches.length && <p class="miao-follow-empty">{tr("我在这儿。有需要留意的笔记，跟我说一声就好。", "Ask me to keep an eye on a note when you need a follow-up.")}</p>}
  </div>;
}

export function FollowMenu(props: {
  board: Companion; jump: (f: Finding) => void;
  focusWatch?: { watchId: string; findingId?: string };
  openFile?: OpenFile; actions?: UIActions;
}) {
  return <CompanionPanel {...props} />;
}

import { useMemo } from "preact/hooks";
import { lineDiff } from "../core/lineDiff";
import { threeWayMerge } from "../core/threeWayMerge";
import type { CommentThread } from "../core/types";
import { Icon, IconButton } from "./shared";
export function DiffReview({ thread, source, close, action, copy, showClose = true }: {
  thread: CommentThread; source: string; close: () => void;
  action: (choice: "apply" | "overwrite" | "keep") => void; copy: (value: string) => void; showClose?: boolean;
}) {
  const proposal = thread.proposal!;
  const merge = useMemo(() => threeWayMerge(proposal.base, source, proposal.proposed), [proposal, source]);
  const diff = useMemo(() => lineDiff(source, merge.kind === "clean" ? merge.text : proposal.proposed), [proposal, source, merge]);
  return <section class="miao-diff-review" aria-label="修改审阅">
    <header><div class="miao-logo"><Icon name="branch" /></div>
      <div><strong>{merge.kind === "conflict" ? "审阅冲突" : "审阅 Pi 的修改"}</strong>
        <small>{merge.kind === "conflict" ? "同一处正文都有修改，请决定保留哪一版。" : merge.autoMerged ? "提案已和当前正文自动合并，未覆盖你的编辑。" : "确认后写回当前笔记，可用撤销恢复。"}</small></div>
      {showClose && <IconButton icon="close" title="关闭 Diff" onClick={close} />}
    </header>
    {merge.kind === "conflict" ? <div class="miao-three-way">
      {([["原始", merge.base], ["当前", merge.current], ["Pi 提案", merge.proposed]] as const).map(([label, text]) =>
        <div key={label}><h4>{label}</h4><pre>{text}</pre></div>)}
    </div> : <div class="miao-diff-lines">{diff.map((part, index) => <div class={part.kind} key={index}>
      {part.lines.map((line, i) => <div key={i}><span>{part.kind === "add" ? "+" : part.kind === "remove" ? "−" : " "}</span><code>{line.replace(/\r?\n$/, "") || " "}</code></div>)}
    </div>)}</div>}
    <footer>{merge.kind === "conflict" ? <>
      <button type="button" class="miao-secondary" onClick={() => copy(proposal.proposed)}>复制提案</button>
      <button type="button" class="miao-secondary" onClick={() => action("keep")}>仅保留当前</button>
      <button type="button" class="miao-accent" onClick={() => action("overwrite")}>覆盖应用</button>
    </> : <><button type="button" class="miao-secondary" onClick={close}>关闭</button>
      <button type="button" class="miao-accent" onClick={() => action("apply")}>应用修改</button></>}</footer>
  </section>;
}

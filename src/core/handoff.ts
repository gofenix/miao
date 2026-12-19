import type { TurnExecutor, TurnRequest } from "../runtime/runTurn";

const SUMMARY_REQUEST = [
  "请仅根据当前会话生成给下一位助手的交接摘要，最多 600 字。",
  "说明用户目标、关键决定与约束、已完成工作、验证结果、涉及文件和待办，注明不确定或未完成的部分。",
  "只输出摘要，不要复述对话、泄露密钥或思考过程。不要调用工具、执行命令、修改文件或继续原任务。"
].join("");

/** One isolated request to the previous native session. No transcript fallback or automatic retries. */
export async function summarizeHandoff(
  run: TurnExecutor, source: NonNullable<TurnRequest["handoffFrom"]>, signal: AbortSignal
): Promise<string | undefined> {
  signal.throwIfAborted();
  const guard = new AbortController();
  const timer = setTimeout(() => guard.abort(new Error("交接摘要生成超时。")), 20_000);
  const combined = AbortSignal.any([signal, guard.signal]);
  let text = "";
  try {
    await run({
      runtime: { agent: source.agent, model: "", thinking: "" },
      summaryOnly: true, sessionId: source.sessionId, prompt: SUMMARY_REQUEST, images: [], signal: combined
    }, {
      session: () => {},
      event: event => {
        if (event.type === "text" && text.length < 1200) text += event.delta.slice(0, 1200 - text.length);
        if (event.type === "tool-start") guard.abort(new Error("交接摘要不允许调用工具。"));
        if (event.type === "error") guard.abort(new Error(event.message));
      }
    });
    combined.throwIfAborted();
    return text.trim() || undefined;
  } finally {
    clearTimeout(timer);
  }
}

export function promptWithHandoff(request: { handoff?: string; prompt: string }, tool = "miao_conversation_history"): string {
  if (!request.handoff) return request.prompt;
  return "【上一个引擎的交接摘要，仅供参考，以本轮请求为准】\n" + request.handoff +
    "\n需要核对细节时可调用 " + tool + " 查询本次对话。\n\n【本轮请求】\n" + request.prompt;
}

import { mkdir, copyFile, lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveAnchor } from "./anchorEngine";
import type { AgentLocation } from "./agentLocation";
import type { DocExecutor } from "./comments";
import { runTurn, type TurnRequest } from "../runtime/runTurn";
import type { RuntimeObserver } from "../runtime/types";
import { agentStatus, errorText, type AnchorTarget, type Range } from "./types";
import { proposedTitle } from "./noteTitle";
import { prepareHistoryBinding } from "../runtime/historyBinding";

function isExistError(error: unknown): boolean {
  return !!error && typeof error === "object" && "code" in error && (error as NodeJS.ErrnoException).code === "EEXIST";
}

// The runtime sees the same selection as context.json. Do not decorate stored messages or steers.
function commentPrompt(prompt: string, target: AnchorTarget | undefined, source: string, range?: Range): string {
  if (target === "document") return `[评论于全文]\n\n${prompt}`;
  if (!range || range.from >= range.to) return prompt;
  const selected = source.slice(range.from, range.to).replace(/\s+/gu, " ").trim();
  if (!selected) return prompt;
  // Limit by code point without allocating an array for the entire selection.
  const chars = Array.from(selected.slice(0, 162));
  const quote = chars.length > 80 ? chars.slice(0, 80).join("") + "…" : selected;
  if (target === "title") return `[评论于标题「${quote}」]\n\n${prompt}`;
  let first = 1, last = 1;
  // Half-open UTF-16 range. A selected trailing LF belongs to its preceding line.
  for (let i = source.indexOf("\n"); i >= 0 && i < range.to - 1; i = source.indexOf("\n", i + 1)) {
    if (i < range.from) first++;
    last++;
  }
  return `[评论于「${quote}」· L${first}${first === last ? "" : "-L" + last}]\n\n${prompt}`;
}

export type DocAgentPaths = {
  historyTool: string;
  historyRoot: string;
  piExtension: string;
};

export function docAgentRunner(
  execute: (cwd: string, request: TurnRequest, observer: RuntimeObserver) => Promise<void>,
  attachmentPath: (relative: string) => string,
  paths?: DocAgentPaths
): DocExecutor {
  return async ({ note, base, block, draft, thread, request, onLive }) => {
    if (request.signal.aborted) throw new DOMException("已停止", "AbortError");
    const beforeTitle = note.title;
    // CLI resume is cwd-sensitive. Recreate only an empty, private directory, never reuse stale files.
    const stable = /^[a-f0-9-]{36}$/i.test(thread.id);
    const prefix = path.join(os.tmpdir(), "miao-obsidian-run-");
    let cwd: string;
    let ownedStable = false;
    let fellBack = false;
    if (stable) {
      const preferred = prefix + thread.id;
      try {
        await mkdir(preferred, { mode: 0o700 });
        cwd = preferred;
        ownedStable = true;
      } catch (error) {
        // Leave leftover / concurrent / symlink paths untouched; continue in a fresh temp dir.
        if (!isExistError(error)) throw error;
        if (request.sessionId)
          throw new Error("原会话的工作目录已被占用，未发送消息。请稍后重试。");
        cwd = await mkdtemp(prefix);
        fellBack = true;
      }
    } else cwd = await mkdtemp(prefix);
    try {
      const target = path.join(cwd, "target.md");
      const titleFile = path.join(cwd, "title.txt");
      const originals = new Set([...thread.messages.flatMap(item => item.attachments?.map(image => image.path) ?? []), ...request.images]);
      const copies = new Map([...originals].map(relative => [relative, path.basename(relative)]));
      const source = thread.anchor.target === "title" ? beforeTitle : base;
      const range = block ?? resolveAnchor(thread.anchor, source).range;
      const location: AgentLocation = {
        note: note.path,
        files: { body: "target.md", title: "title.txt", source: "before.md",
          ...(draft && { draft: "draft.md" }),
          ...(draft?.title != null && { draftTitle: "draft-title.txt" }) },
        anchor: { from: range?.from, to: range?.to, target: block ? "body" : thread.anchor.target ?? "body" },
        tools: { history: paths?.historyTool ?? "" },
        historyRoot: paths?.historyRoot ?? ""
      };
      await Promise.all([
        writeFile(path.join(cwd, "before.md"), base),
        writeFile(target, base),
        // A previous attempt is reference material only. Never prefill the write target with it.
        draft && writeFile(path.join(cwd, "draft.md"), draft.body),
        draft?.title != null && writeFile(path.join(cwd, "draft-title.txt"), draft.title),
        writeFile(titleFile, beforeTitle),
        // Neutral structured location only — no messages, edit outcomes, or instructions.
        writeFile(path.join(cwd, "context.json"), JSON.stringify(location, null, 2)),
        ...[...copies].map(([relative, name]) => copyFile(attachmentPath(relative), path.join(cwd, name)))
      ]);
      const images = request.images.map(relative => path.join(cwd, copies.get(relative)!));
      let binding: Awaited<ReturnType<typeof prepareHistoryBinding>> | undefined;
      try {
        binding = paths?.historyTool
          ? await prepareHistoryBinding({
            ...location,
            files: { ...location.files, body: target }
          }, paths.piExtension, request.env)
          : undefined;
        const result = await runTurn((attempt, observer) => execute(cwd, attempt, observer),
          {
            ...request,
            scratch: !ownedStable,
            sessionId: fellBack ? undefined : request.sessionId,
            prompt: block ? request.prompt : commentPrompt(request.prompt, thread.anchor.target, source, range),
            images,
            instructions: undefined,
            mcpConfigFile: binding?.mcpConfigFile,
            piExtension: binding?.piExtension,
            env: binding?.env ?? request.env,
            commentThreadId: block ? undefined : thread.id
          },
          (segments, text, retrying, label) => onLive({ segments, text, retrying, [agentStatus]: label }));
        if (fellBack && result.sessionId) result.sessionId = undefined;
        // Always harvest staged edits before scratch cleanup — stop/error/length must not
        // silently delete a successful target.md/title.txt mutation with no recovery path.
        const readOutput = async (name: string, limit: number) => {
          const file = await lstat(name);
          if (!file.isFile() || file.size > limit) throw new Error("Agent 的 " + path.basename(name) + " 不再是有效的文本文件。");
          return new TextDecoder("utf-8", { fatal: true }).decode(await readFile(name));
        };
        // Comments can recover each output independently. An inline block must
        // never expose an adoptable body if its out-of-scope title cannot be verified.
        const [body, title] = await Promise.allSettled([
          readOutput(target, 16 * 1024 * 1024),
          readOutput(titleFile, 4096).then(value => value === beforeTitle ? undefined : proposedTitle(value, beforeTitle))
        ]);
        const errors = [body, title].flatMap(output => output.status === "rejected" ? [errorText(output.reason)] : []);
        if (errors.length) {
          if (result.status === "done") result.status = "error";
          result.error = [result.error, ...errors].filter(Boolean).join(" ");
        }
        return {
          ...result,
          proposed: body.status === "fulfilled" && (!block || title.status === "fulfilled") ? body.value : undefined,
          proposedTitle: title.status === "fulfilled" ? title.value : undefined
        };
      } finally {
        await binding?.dispose().catch(() => {});
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  };
}

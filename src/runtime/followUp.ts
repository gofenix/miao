import { mkdtemp, realpath, rm, stat, readFile, symlink, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { validScope, type Observation, type Watch } from "../core/companion";
import { OwnedProcess } from "./ownedProcess";
import type { FoundRuntime } from "./runtimeDiscovery";
import { checkClaudeModel } from "./claudeAdapter";
import { rejectAgyModel } from "./agyModel";

// Resolve the real file first. No symlinks, hidden folders, recursive discovery,
// open editor buffers, conversation history or tool permissions for scheduled work.
export async function savedNotes(root: string, paths: string[]) {
  if (!validScope(paths)) throw new Error("关注范围无效。");
  const base = await realpath(root);
  const notes = [];
  let remaining = 64 * 1024;
  for (const name of paths) {
    const file = path.join(base, name);
    if (await realpath(file) !== file || !file.startsWith(base + path.sep)) throw new Error("不支持链接文件。");
    const info = await stat(file);
    if (!info.isFile() || info.size > remaining) throw new Error("关注的笔记合计不能超过 64 KB。");
    const bytes = await readFile(file);
    remaining -= bytes.length;
    if (remaining < 0) throw new Error("笔记超过 64 KB。");
    notes.push({ path: name, text: bytes.toString("utf8") });
  }
  return notes;
}

export async function noteSnapshot(root: string, paths: string[]) {
  const notes = await savedNotes(root, paths);
  return { notes, digest: createHash("sha256").update(JSON.stringify(notes)).digest("hex") };
}

export function followArgs({ agent, model, thinking }: Watch["runtime"]) {
  rejectAgyModel(model);
  if (agent === "codex") {
    // Read-only alone still allows shell reads outside the attached note.
    const args = ["exec", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check",
      "--sandbox", "read-only", "--no-subagents", "-c", 'web_search="disabled"', "-c", "project_doc_max_bytes=0"];
    for (const feature of ["shell_tool", "shell_snapshot", "unified_exec", "view_image", "computer_use",
      "apps", "plugins", "hooks", "image_generation", "memories", "code_mode_host"])
      args.push("--disable", feature);
    if (model) args.push("--model=" + model);
    if (thinking) args.push("-c", "model_reasoning_effort=" + JSON.stringify(thinking));
    return [...args, "-"];
  }
  if (agent !== "pi" && agent !== "claude") throw new Error("该 Agent 不支持只读检查。");
  const args = agent === "pi"
    ? ["-p", "--no-tools", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-session"]
    : ["-p", "--bare", "--tools", "", "--strict-mcp-config", "--no-session-persistence", "--max-turns", "1", "--output-format", "text"];
  if (model) args.push("--model", model);
  if (thinking) args.push(agent === "pi" ? "--thinking" : "--effort", thinking);
  return args;
}

// A null reply is an explicit choice. No matching against phrases in model output.
export function observation(output: string): Observation {
  const raw = output.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  let data: unknown;
  try { data = JSON.parse(raw.startsWith("{") ? raw : fenced?.[1] ?? raw); } catch { throw new Error("未收到有效的跟进结果。"); }
  if (!data || typeof data !== "object" || !("reply" in data) ||
      (data.reply !== null && typeof data.reply !== "string") ||
      ("memory" in data && typeof data.memory !== "string")) throw new Error("跟进结果格式不完整。");
  return { reply: data.reply, memory: "memory" in data ? data.memory as string : undefined };
}

export async function followUp(root: string, w: Watch, found: FoundRuntime, signal: AbortSignal, prepared?: Awaited<ReturnType<typeof savedNotes>>) {
  const args = followArgs(w.runtime);
  signal.throwIfAborted();
  const notes = prepared ?? await savedNotes(root, w.paths);
  const temp = await mkdtemp(path.join(os.tmpdir(), "miao-follow-"));
  try {
    let cwd = temp, env = found.env;
    if (w.runtime.agent === "codex") {
      // --ignore-user-config still discovers hooks.json in the regular Codex home.
      // Share only the CLI login, never copy or parse credentials.
      const home = path.join(temp, "codex");
      cwd = path.join(temp, "work");
      await mkdir(cwd, { mode: 0o700 });
      await mkdir(home, { mode: 0o700 });
      const login = path.join(env.CODEX_HOME || path.join(env.HOME || os.homedir(), ".codex"), "auth.json");
      if (!(await stat(login).catch(() => undefined))?.isFile())
        throw new Error("请先使用 Codex CLI 登录。后台跟进需要本机文件登录。");
      await symlink(login, path.join(home, "auth.json"), "file");
      env = { ...env, CODEX_HOME: home };
    }
    if (w.runtime.agent === "claude") await checkClaudeModel({ ...found, cwd, model: w.runtime.model, prompt: w.question });
    signal.throwIfAborted();
    return await new Promise<Observation>((resolve, reject) => {
      const proc = new OwnedProcess(found.binary, args, cwd, env, true);
      const stop = () => proc.stop();
      signal.addEventListener("abort", stop, { once: true });
      let output = "", failed = false;
      proc.child.stdout!.setEncoding("utf8").on("data", chunk => {
        if (output.length + chunk.length > 16000) { failed = true; stop(); }
        else output += chunk;
      });
      proc.child.stderr!.resume();
      proc.child.on("error", reject);
      proc.child.stdin!.on("error", () => { failed = true; stop(); });
      proc.child.on("close", code => {
        signal.removeEventListener("abort", stop);
        if (failed || code !== 0 || !output.trim() || signal.aborted)
          reject(new Error("只读检查未完成，请检查 CLI 版本、模型和登录状态。"));
        else {
          try { resolve(observation(output)); } catch (error) { reject(error); }
        }
      });
      // Only this watch's bounded state, never an entire conversation or other watches.
      proc.child.stdin!.end(JSON.stringify({
        question: w.question, context: w.context, previousObservation: w.memory, lastDeliveredReply: w.lastReply,
        notes, responseFormat: { type: "json_object", properties: {
          reply: "Message for the original conversation, or null when there is nothing worth sending",
          memory: "Short factual observation for the next check, including when silent"
        }, required: ["reply", "memory"] }
      }));
    });
  } finally { await rm(temp, { recursive: true, force: true }); }
}

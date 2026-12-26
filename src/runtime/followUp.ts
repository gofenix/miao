import { tr } from "../i18n";
import { mkdtemp, realpath, rm, stat, readFile, symlink, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { validScope, type Observation, type Watch } from "../core/companion";
import { OwnedProcess } from "./ownedProcess";
import type { FoundRuntime } from "./runtimeDiscovery";
import { checkClaudeModel } from "./claudeAdapter";
import { rejectAgyModel } from "./agyModel";

const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

// Resolve the real file first. No symlinks, hidden folders, recursive discovery,
// open editor buffers, conversation history or tool permissions for scheduled work.
export async function savedNotes(root: string, paths: string[]) {
  if (!validScope(paths)) throw new Error(tr("跟进范围无效。", "Invalid follow-up scope."));
  const base = await realpath(root);
  const notes = [];
  let remaining = 64 * 1024;
  for (const name of paths) {
    const file = path.join(base, name);
    if (await realpath(file) !== file || !file.startsWith(base + path.sep)) throw new Error(tr("不支持链接文件。", "Symbolic links are not supported."));
    const info = await stat(file);
    if (!info.isFile() || info.size > remaining) throw new Error(tr("留意的笔记合计不能超过 64 KB。", "Notes for a follow-up cannot exceed 64 KB in total."));
    const bytes = await readFile(file);
    remaining -= bytes.length;
    if (remaining < 0) throw new Error(tr("笔记超过 64 KB。", "The note exceeds 64 KB."));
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
  if (agent !== "pi" && agent !== "claude") throw new Error(tr("这位同事暂时不支持只读跟进。", "This agent does not support read-only follow-ups."));
  const args = agent === "pi"
    ? ["-p", "--no-tools", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-session"]
    : ["-p", "--bare", "--tools", "", "--strict-mcp-config", "--no-session-persistence", "--max-turns", "1", "--output-format", "text"];
  if (model) args.push("--model", model);
  if (thinking) args.push(agent === "pi" ? "--thinking" : "--effort", thinking);
  return args;
}

function extractJsonObject(raw: string): string | undefined {
  const start = raw.indexOf("{");
  if (start < 0) return;
  let depth = 0, inString = false, escape = false;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") { inString = true; continue; }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return raw.slice(start, i + 1);
    }
  }
}

function asObservation(data: unknown): Observation | undefined {
  if (!data || typeof data !== "object" || !("reply" in data)) return;
  const reply = (data as { reply: unknown }).reply;
  if (reply !== null && typeof reply !== "string") return;
  if ("memory" in data) {
    const memory = (data as { memory: unknown }).memory;
    if (memory != null && typeof memory !== "string") return;
    return { reply, memory: memory == null ? undefined : memory };
  }
  return { reply, memory: undefined };
}

// A null reply is an explicit choice. No matching against phrases in model output.
export function observation(output: string): Observation {
  const raw = output.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const candidates = [raw.startsWith("{") ? raw : undefined, fenced?.[1], extractJsonObject(raw), raw]
    .filter((value, index, all): value is string => !!value && all.indexOf(value) === index);
  for (const candidate of candidates) {
    try {
      const parsed = asObservation(JSON.parse(candidate.trim()));
      if (parsed) return parsed;
    } catch { /* Try the next envelope. */ }
  }
  throw new Error(tr("没有收到有效的跟进结果。", "The agent did not return a valid follow-up result."));
}

function followFailure(stderr: string) {
  const detail = stderr.replace(ANSI, "").replace(/\s+/g, " ").trim().slice(0, 500);
  return new Error(detail
    ? tr("这次跟进没有完成。", "The follow-up failed. ") + detail
    : tr("这次跟进没有完成。可以看看命令行版本、模型和登录是否正常。", "The follow-up failed. Check your CLI version, model, and sign-in status."));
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
        throw new Error(tr("请先登录 Codex。后台跟进需要本机已经登录。", "Sign in to Codex on this device to enable background follow-ups."));
      await symlink(login, path.join(home, "auth.json"), "file");
      env = { ...env, CODEX_HOME: home };
    }
    if (w.runtime.agent === "claude") await checkClaudeModel({ ...found, cwd, model: w.runtime.model, prompt: w.question });
    signal.throwIfAborted();
    return await new Promise<Observation>((resolve, reject) => {
      const proc = new OwnedProcess(found.binary, args, cwd, env, true);
      const stop = () => proc.stop();
      signal.addEventListener("abort", stop, { once: true });
      let output = "", stderr = "", failed = false;
      proc.child.stdout!.setEncoding("utf8").on("data", chunk => {
        if (output.length + chunk.length > 16000) { failed = true; stop(); }
        else output += chunk;
      });
      proc.child.stderr!.setEncoding("utf8").on("data", chunk => {
        if (stderr.length < 800) stderr += chunk;
      });
      proc.child.on("error", reject);
      proc.child.stdin!.on("error", () => { failed = true; stop(); });
      proc.child.on("close", code => {
        signal.removeEventListener("abort", stop);
        if (failed || code !== 0 || !output.trim() || signal.aborted)
          reject(followFailure(stderr));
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

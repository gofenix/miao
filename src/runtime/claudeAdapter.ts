import { tr } from "../i18n";
import { isAgyModel, rejectAgyModel } from "./agyModel";
import { promptWithHandoff } from "../core/handoff";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { list, obj, str, Stdio, type Frame } from "./stdio";
import type { RuntimeConnection, RuntimeObserver, RuntimeRequest } from "./types";
import type { RuntimeCatalogSnapshot } from "./runtimeSelection";

const aliases = ["sonnet", "opus", "haiku"];
async function claudeModels(env = process.env) {
  const root = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  const settings = obj(JSON.parse(await readFile(path.join(root, "settings.json"), "utf8").catch(() => "{}")));
  const picker = obj(settings.modelPicker);
  // Claude receives only --model, so an ambiguous bare ID cannot select a safe provider.
  const agyIds = new Set<string>();
  for (const option of list(picker.options)) {
    const id = str(option.model).trim();
    if (id && isAgyModel(id, str(option.provider))) agyIds.add(id);
  }
  const variable = (key: string) => env[key] || str(obj(settings.env)[key]);
  const family = (alias: string) => variable("ANTHROPIC_DEFAULT_" + alias.toUpperCase() + "_MODEL");
  const resolve = (id: string) => {
    const alias = id.trim().toLowerCase();
    return aliases.includes(alias) ? family(alias) || id : id;
  };
  const providerFor = (id: string) => agyIds.has(id.trim()) || agyIds.has(resolve(id).trim()) ? "agy" : undefined;
  return { picker, providerFor, model: variable("ANTHROPIC_MODEL") || str(settings.model), family, resolve };
}

export async function checkClaudeModel(request: RuntimeRequest): Promise<void> {
  const selected = request.model?.trim();
  rejectAgyModel(selected);
  const { model, resolve, providerFor } = await claudeModels(request.env);
  const id = selected || model;
  rejectAgyModel(resolve(id), providerFor(id));
}

export async function claudeCatalog(): Promise<RuntimeCatalogSnapshot> {
  const { picker, model, family, resolve, providerFor } = await claudeModels();
  const choices = new Map<string, string>();
  const add = (id: string, label = id) => {
    if (id && !isAgyModel(resolve(id), providerFor(id)) && !choices.has(id)) choices.set(id, label || id);
  };
  for (const option of list(picker.options)) add(str(option.model), str(option.label));
  add(model);
  for (const alias of aliases) add(family(alias));
  if (!picker.replaceBuiltInOptions) for (const alias of aliases) add(alias);
  const efforts = ["low", "medium", "high", "xhigh", "max"];
  return { defaultEfforts: efforts, models: [...choices].map(([id, name]) => ({ id, name, efforts })) };
}

export function claudeStream(observer: RuntimeObserver) {
  let replied = false;
  // Claude may replay streamed blocks in a final assistant frame.
  const streamed = { text: 0, thinking: 0 };
  let current: string | undefined;
  return (frame: Frame): boolean => {
    if (frame.type === "system" && frame.subtype === "init" && str(frame.session_id)) observer.session(str(frame.session_id));
    if (frame.type === "system" && frame.subtype === "api_retry") observer.event({ type: "retry" });
    if (frame.type === "system" && frame.subtype === "status") observer.event({ type: "status", label: str(frame.status) });
    if (frame.type === "tool_progress" && str(frame.tool_name)) observer.event({ type: "status", label: str(frame.tool_name) });
    if (frame.type === "stream_event") {
      const event = obj(frame.event), delta = obj(event.delta);
      if (event.type === "message_start") streamed.text = streamed.thinking = 0;
      if (event.type === "message_start" || event.type === "content_block_start") current = undefined;
      const kind = delta.type === "text_delta" ? "text" : delta.type === "thinking_delta" ? "thinking" : undefined;
      if (kind && str(delta[kind])) {
        if (kind === "text") replied = true;
        const key = kind + ":" + event.index;
        if (current !== key) streamed[kind]++;
        current = key;
        observer.event({ type: kind, delta: str(delta[kind]) });
      }
    }
    if (frame.type === "assistant" || frame.type === "user") {
      for (const block of list(obj(frame.message).content)) {
        if (frame.type === "assistant" && (block.type === "text" || block.type === "thinking")) {
          const kind = block.type;
          if (streamed[kind]) streamed[kind]--;
          else if (str(block[kind])) {
            if (kind === "text") replied = true;
            observer.event({ type: kind, delta: str(block[kind]) });
          }
        }
        if (block.type === "tool_use") {
          const input = obj(block.input), name = str(block.name), target = str(input.file_path);
          const mutation = name === "Write" && typeof input.content === "string" ? { content: input.content }
            : name === "Edit" && typeof input.old_string === "string" && typeof input.new_string === "string"
              ? { edits: [{ oldText: input.old_string, newText: input.new_string }] } : undefined;
          observer.event({ type: "tool-start", id: str(block.id), name, target, mutation,
            summary: JSON.stringify(block.input ?? {}) });
        }
        if (block.type === "tool_result") observer.event({ type: "tool-end", id: str(block.tool_use_id),
          summary: typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? ""), failed: !!block.is_error });
      }
    }
    if (frame.type !== "result") return false;
    if (frame.is_error || frame.subtype !== "success") {
      const subtype = str(frame.subtype);
      const mapped = subtype === "error_max_turns" ? tr("Claude Code 达到了本轮步数上限。", "Claude Code reached the step limit for this turn.")
        : subtype === "error_during_execution" ? tr("Claude Code 执行过程中出错了。", "Claude Code encountered an error.")
        : subtype === "error_max_budget_usd" ? tr("Claude Code 达到了费用上限。", "Claude Code reached its spending limit.")
        : "";
      throw new Error(mapped || str(frame.result) || tr("Claude Code 未完成回复。", "Claude Code did not finish responding."));
    }
    if (!replied && str(frame.result)) observer.event({ type: "text", delta: str(frame.result) });
    return true;
  };
}

export class ClaudeAdapter extends Stdio implements RuntimeConnection {
  readonly kind = "claude";
  readonly acceptsSteering = false;
  async run(request: RuntimeRequest, observer: RuntimeObserver): Promise<void> {
    await checkClaudeModel(request);
    const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--include-partial-messages", "--permission-mode", request.fullAccess === false ? "dontAsk" : "bypassPermissions"];
    if (request.scratch) args.push("--no-session-persistence");
    else if (request.sessionId) args.push("--resume", request.sessionId);
    if (request.model) args.push("--model", request.model);
    if (request.thinking) args.push("--effort", request.thinking);
    // Never --append-system-prompt from the plugin.
    if (request.mcpConfigFile) args.push("--mcp-config", request.mcpConfigFile);
    const images = await Promise.all((request.images ?? []).map(async file => ({
      type: "image", source: { type: "base64", media_type: "image/" + path.extname(file).slice(1).replace(/^jpg$/, "jpeg"),
        data: (await readFile(file)).toString("base64") }
    })));
    const message = { role: "user", content: [...images, { type: "text", text: promptWithHandoff(request) }] };
    const accept = claudeStream(request.scratch ? { event: observer.event, session: () => {} } : observer);
    await this.exchange<void>(request, args, { type: "user", message }, (frame, channel) => {
      if (frame.type !== "system" || frame.subtype === "init") channel.started();
      if (accept(frame)) channel.done();
    }, true);
    observer.event({ type: "completed" });
  }
}

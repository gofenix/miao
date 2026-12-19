import { promptWithHandoff } from "../core/handoff";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { list, obj, str, Stdio, type Frame } from "./stdio";
import type { RuntimeConnection, RuntimeObserver, RuntimeRequest } from "./types";
import type { RuntimeCatalogSnapshot } from "./runtimeSelection";

export async function claudeCatalog(): Promise<RuntimeCatalogSnapshot> {
  const root = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  const settings = obj(JSON.parse(await readFile(path.join(root, "settings.json"), "utf8").catch(() => "{}")));
  const choices = new Map<string, string>();
  const add = (id: string, label = id) => {
    if (id && !/^agy-cli\//i.test(id) && !choices.has(id)) choices.set(id, label || id);
  };
  const picker = obj(settings.modelPicker);
  for (const option of list(picker.options)) add(str(option.model), str(option.label));
  add(str(settings.model));
  for (const family of ["HAIKU", "SONNET", "OPUS"]) add(str(obj(settings.env)["ANTHROPIC_DEFAULT_" + family + "_MODEL"]));
  if (!picker.replaceBuiltInOptions) for (const alias of ["sonnet", "opus", "haiku"]) add(alias);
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
    if (frame.is_error || frame.subtype !== "success") throw new Error(str(frame.result) || str(frame.subtype) || "Claude Code 未完成回复。");
    if (!replied && str(frame.result)) observer.event({ type: "text", delta: str(frame.result) });
    return true;
  };
}

export class ClaudeAdapter extends Stdio implements RuntimeConnection {
  readonly kind = "claude";
  readonly acceptsSteering = false;
  async run(request: RuntimeRequest, observer: RuntimeObserver): Promise<void> {
    const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--include-partial-messages"];
    if (request.summaryOnly) args.push("--tools", "");
    else args.push("--permission-mode", "bypassPermissions");
    if (request.scratch) args.push("--no-session-persistence");
    else if (request.sessionId) args.push("--resume", request.sessionId);
    if (request.model) args.push("--model", request.model);
    if (request.thinking) args.push("--effort", request.thinking);
    // Never --append-system-prompt from the plugin.
    if (!request.summaryOnly && request.mcpConfigFile) args.push("--mcp-config", request.mcpConfigFile);
    const images = await Promise.all((request.images ?? []).map(async file => ({
      type: "image", source: { type: "base64", media_type: "image/" + path.extname(file).slice(1).replace(/^jpg$/, "jpeg"),
        data: (await readFile(file)).toString("base64") }
    })));
    const message = { role: "user", content: [...images, { type: "text", text: promptWithHandoff(request) }] };
    const accept = claudeStream(request.scratch ? { event: observer.event, session: () => {} } : observer);
    await this.exchange<void>(request, args, { type: "user", message }, (frame, channel) => {
      if (accept(frame)) channel.done();
    }, true);
    observer.event({ type: "completed" });
  }
}

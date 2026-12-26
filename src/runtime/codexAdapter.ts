import { tr } from "../i18n";
import { isAgyModel, rejectAgyModel } from "./agyModel";
import { promptWithHandoff } from "../core/handoff";
import { readFile } from "node:fs/promises";
import os from "node:os";
import { list, obj, str, Stdio, type Frame } from "./stdio";
import type { FoundRuntime } from "./runtimeDiscovery";
import type { RuntimeCatalogSnapshot, RuntimeModel } from "./runtimeSelection";
import type { RuntimeConnection, RuntimeObserver, RuntimeRequest } from "./types";

const MIAO_SAFE_TOOLS = [
  "miao_follow_up", "miao_note_read", "miao_conversation_history", "miao_comment",
  "miao_history_location", "miao_history_list", "miao_history_show", "miao_history_restore"
];

async function mcpConfigFromFile(file: string | undefined, _fullAccess: boolean): Promise<Record<string, unknown> | undefined> {
  if (!file) return undefined;
  try {
    const doc = JSON.parse(await readFile(file, "utf8")) as { mcpServers?: Record<string, unknown> };
    const server = obj(doc.mcpServers?.["miao-history"]);
    // Miao's own collaboration tools stay available even when vault full access is off.
    if (Array.isArray(server.args) && server.args.includes("--plugin")) {
      const approved = Object.fromEntries(MIAO_SAFE_TOOLS.map(name => [name, { approval_mode: "approve" }]));
      server.tools = { ...obj(server.tools), ...approved };
    }
    return doc.mcpServers ? { mcp_servers: doc.mcpServers } : undefined;
  } catch {
    return undefined;
  }
}

const init = { id: 1, method: "initialize", params: { clientInfo: { name: "miao", title: "Miao", version: "1" } } };
const args = ["app-server", "--listen", "stdio://"];
function check(frame: Frame, send: (frame: Frame) => void): boolean {
  if (frame.error) throw new Error(str(obj(frame.error).message) || tr("Codex 请求失败。", "Codex request failed."));
  if (frame.method && frame.id != null) {
    // Never authorize extra file, network or tool permissions on behalf of the user.
    const { method, id } = frame;
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval")
      send({ id, result: { decision: "decline" } });
    else if (method === "item/permissions/requestApproval") send({ id, result: { permissions: {} } });
    else if (method === "mcpServer/elicitation/request") send({ id, result: { action: "decline" } });
    else send({ id, error: { code: -32601, message: "Interactive approval unavailable" } });
    return false;
  }
  if (frame.id === 1) send({ method: "initialized" });
  return true;
}
export function codexStream(observer: RuntimeObserver) {
  const streamed = new Set<string>();
  return (method: string, params: Frame): boolean => {
    if (method === "item/agentMessage/delta") {
      streamed.add(str(params.itemId));
      observer.event({ type: "text", delta: str(params.delta) });
    } else if (method === "item/reasoning/summaryTextDelta") {
      observer.event({ type: "thinking", delta: str(params.delta) });
    } else if (method === "item/mcpToolCall/progress") {
      observer.event({ type: "status", label: str(params.message) });
    } else if (method === "item/started" || method === "item/completed") {
      const item = obj(params.item), id = str(item.id), name = str(item.type);
      const end = method === "item/completed";
      if (name === "agentMessage") {
        if (end && !streamed.has(id) && str(item.text)) observer.event({ type: "text", delta: str(item.text) });
      } else if (id && !["userMessage", "reasoning", "plan"].includes(name)) {
        const changes = list(item.changes);
        const failed = ["failed", "declined", "cancelled"].includes(str(item.status)) || !!item.exitCode;
        if (!end) {
          const input = item.command ?? item.arguments ?? item.changes ?? item.query ?? item.path ?? item;
          observer.event({ type: "tool-start", id, name: str(item.tool) || name, server: str(item.server) || undefined,
            summary: typeof input === "string" ? input : JSON.stringify(input) });
        } else {
          const output = item.error ?? item.aggregatedOutput ?? item.result ?? item.contentItems ?? item.changes ?? item.status ?? "";
          observer.event({ type: "tool-end", id, failed: failed || item.success === false,
            summary: typeof output === "string" ? output : JSON.stringify(output), durationMs: Number(item.durationMs) || undefined });
          if (name === "fileChange" && item.status === "completed") for (const change of changes) {
            const kind = obj(change.kind);
            if (typeof change.diff !== "string" || kind.move_path || !str(change.path)) continue;
            if (kind.type === "add" || kind.type === "update") observer.event({ type: "file-change", target: str(change.path),
              mutation: kind.type === "add" ? { content: change.diff } : { patch: change.diff } });
          }
        }
      }
    } else if (method === "error" && params.willRetry) observer.event({ type: "retry" });
    else if (method === "error") throw new Error(str(obj(params.error).message) || tr("Codex 调用失败。", "Codex call failed."));
    else if (method === "turn/completed") {
      const turn = obj(params.turn);
      if (turn.status !== "completed") throw new Error(str(obj(turn.error).message) || tr("Codex 未完成回复。", "Codex did not finish responding."));
      return true;
    }
    return false;
  };
}
export class CodexAdapter extends Stdio implements RuntimeConnection {
  readonly kind = "codex";
  readonly acceptsSteering = true;
  catalog(found: FoundRuntime): Promise<RuntimeCatalogSnapshot> {
    const models: RuntimeModel[] = [];
    let defaultModel = "";
    return this.exchange({ ...found, cwd: os.homedir(), prompt: "" }, args, init, (frame, { send, done }) => {
      if (!check(frame, send) || !frame.id) return;
      const result = obj(frame.result);
      if (frame.id === 2) {
        for (const entry of list(result.data)) {
          const id = str(entry.model) || str(entry.id);
          if (!id || entry.hidden || isAgyModel(id, str(entry.provider) || str(entry.modelProvider)) ||
              isAgyModel(str(entry.id))) continue;
          if (entry.isDefault) defaultModel = id;
          models.push({ id, name: str(entry.displayName) || id,
            efforts: list(entry.supportedReasoningEfforts).map(e => str(e.reasoningEffort)).filter(Boolean) });
        }
        if (!result.nextCursor) {
          done({ models, defaultEfforts: models.find(m => m.id === defaultModel)?.efforts ?? models[0]?.efforts ?? [] });
          return;
        }
      }
      send({ id: 2, method: "model/list", params: { cursor: result.nextCursor, limit: 100 } });
    }, false, 15000);
  }
  async run(request: RuntimeRequest, observer: RuntimeObserver): Promise<void> {
    rejectAgyModel(request.model);
    const accept = codexStream(observer);
    let threadId = "";
    let pending: { resolve: () => void; reject: (error: Error) => void } | undefined;
    const steering = request.steering;
    const fullAccess = request.fullAccess !== false;
    const approvalPolicy = fullAccess ? "never" : "on-request";
    const config = await mcpConfigFromFile(request.mcpConfigFile, fullAccess);
    try {
      await this.exchange<void>(request, args, init, (frame, { send, done, started }) => {
        if (!frame.method && frame.id === 4 && pending) {
          if (frame.error) pending.reject(new Error(str(obj(frame.error).message) || tr("Codex 未接受补充说明。", "Codex did not accept the additional instructions.")));
          else pending.resolve();
          pending = undefined;
          return;
        }
        if (!check(frame, send)) return;
        if (frame.id === 1) {
          // No developerInstructions from the plugin — tools arrive via ephemeral mcp_servers config.
          send({ id: 2, method: request.sessionId ? "thread/resume" : "thread/start", params: {
            threadId: request.sessionId, ephemeral: request.scratch || undefined, cwd: request.cwd,
            sandbox: fullAccess ? "danger-full-access" : "workspace-write", approvalPolicy,
            model: request.model || undefined, config
          } });
        } else if (frame.id === 2) {
          const result = obj(frame.result), thread = obj(result.thread);
          rejectAgyModel(str(result.model), str(result.modelProvider) || str(thread.modelProvider));
          threadId = str(thread.id);
          if (!threadId) throw new Error(tr("未获得 Codex 会话 ID。", "Codex did not return a session ID."));
          // Persist the thread with turn/start before publishing the ID. A stop that
          // happens as soon as the ID appears can then resume; thread/start alone leaves no rollout.
          send({ id: 3, method: "turn/start", params: { threadId, cwd: request.cwd,
            approvalPolicy, sandboxPolicy: fullAccess ? { type: "dangerFullAccess" } : { type: "workspaceWrite", networkAccess: false },
            model: request.model || undefined,
            effort: request.thinking || undefined, input: [{ type: "text", text: promptWithHandoff(request), text_elements: [] },
              ...(request.images ?? []).map(path => ({ type: "localImage", path }))] } });
        } else if (frame.id === 3) {
          started();
          if (!request.scratch) observer.session(threadId);
          if (steering) {
            const expectedTurnId = str(obj(obj(frame.result).turn).id);
            if (expectedTurnId) steering.send = text => new Promise((resolve, reject) => {
              if (pending) throw new Error(tr("请等待上一条补充说明确认后再发送。", "Wait for the previous instructions to be acknowledged before sending more."));
              pending = { resolve, reject };
              send({ id: 4, method: "turn/steer", params: { threadId, expectedTurnId,
                input: [{ type: "text", text, text_elements: [] }] } });
            });
          }
        } else if (threadId && obj(frame.params).threadId === threadId && accept(str(frame.method), obj(frame.params))) done();
      });
    } finally {
      if (steering) delete steering.send;
      pending?.reject(new Error(tr("本轮回复已结束，补充说明未能送达。", "The turn ended before the additional instructions could be delivered.")));
    }
    observer.event({ type: "completed" });
  }
}

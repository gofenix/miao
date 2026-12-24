import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { agentLocationJson, type AgentLocation } from "../core/agentLocation";
import type { Message } from "../core/types";
import { serveCurrentNote } from "./currentNote";
import { serveTurnActions, type CommentAction } from "./turnActions";
import { resolveNodeCommand } from "./nodeBinary";

export type HistoryBinding = {
  location: AgentLocation;
  locationFile: string;
  mcpConfigFile: string;
  piExtension: string;
  /** Only MIAO_* keys — merge onto found.env so CLI PATH is never replaced by lean GUI PATH. */
  env: NodeJS.ProcessEnv;
  root: string;
  /** Absolute vault body when `location.files.body` is a controlled staging copy. */
  liveBody?: string;
  /** Body text at bind time (staging snapshot). */
  snapshot: string;
  nodeCommand: string;
  dispose(): Promise<void>;
};

export type PrepareHistoryOptions = {
  /**
   * When set, copy this live vault path into a controlled staging body.
   * Restore tools write only the staging file; the plugin applies via three-way merge.
   */
  liveBody?: string;
  /** Editor text captured with the selection, including unsaved changes. */
  snapshot?: string;
};

export type McpServerOptions = {
  liveBody?: string;
  /** Absolute path to location.json — Codex strips process env; pass via mcp env + --location. */
  locationFile?: string;
};

export function mcpServerConfig(location: AgentLocation, nodeCommand: string, options?: string | McpServerOptions) {
  // Legacy callers passed liveBody as the third positional string.
  const opts: McpServerOptions = typeof options === "string" ? { liveBody: options } : (options ?? {});
  const args = [
    location.tools.history,
    "mcp",
    "--root", location.historyRoot,
    "--note", location.note,
    "--body", path.resolve(location.files.body)
  ];
  if (opts.liveBody) args.push("--live", path.resolve(opts.liveBody));
  if (opts.locationFile) args.push("--location", path.resolve(opts.locationFile));
  const locationFile = opts.locationFile ? path.resolve(opts.locationFile) : undefined;
  return {
    command: nodeCommand,
    args,
    // Literal env overlay survives Codex's MCP env whitelist filter (process MIAO_* is dropped).
    ...(locationFile ? { env: { MIAO_LOCATION: locationFile } } : {})
  };
}

export function mcpConfigDocument(location: AgentLocation, nodeCommand: string, options?: string | McpServerOptions) {
  return {
    mcpServers: {
      "miao-history": mcpServerConfig(location, nodeCommand, options)
    }
  };
}

/** Prepare ephemeral location + MCP config files for one turn (no global config writes). */
export async function prepareHistoryBinding(
  location: AgentLocation,
  piExtensionPath: string,
  baseEnv?: NodeJS.ProcessEnv,
  options?: PrepareHistoryOptions
): Promise<HistoryBinding> {
  // Resolve node before allocating temp dirs — fail closed if Electron has no system node.
  const nodeCommand = await resolveNodeCommand(baseEnv ?? process.env);
  const root = await mkdtemp(path.join(os.tmpdir(), "miao-obsidian-tools-"));
  const dispose = async () => {
    await rm(root, { recursive: true, force: true });
  };
  try {
    const liveBody = options?.liveBody ? path.resolve(options.liveBody) : undefined;
    let bodyPath = path.resolve(location.files.body);
    let snapshot = "";
    if (liveBody) {
      snapshot = options?.snapshot ?? await readFile(liveBody, "utf8");
      bodyPath = path.join(root, "body.md");
      await writeFile(bodyPath, snapshot);
    } else {
      try { snapshot = await readFile(bodyPath, "utf8"); }
      catch { snapshot = ""; }
    }
    const bound: AgentLocation = {
      ...location,
      files: { ...location.files, body: bodyPath }
    };
    const locationFile = path.join(root, "location.json");
    const mcpConfigFile = path.join(root, "mcp.json");
    // Restore must read the same buffer as the anchor. Only the plugin merges it back.
    const toolLiveBody = options?.snapshot === undefined ? liveBody : undefined;
    await Promise.all([
      writeFile(locationFile, agentLocationJson(bound)),
      writeFile(mcpConfigFile, JSON.stringify(mcpConfigDocument(bound, nodeCommand, { liveBody: toolLiveBody, locationFile }), null, 2))
    ]);
    // Only MIAO_* — do not prepend plugin dir to PATH, do not clobber found.env.PATH.
    const env: NodeJS.ProcessEnv = {
      MIAO_LOCATION: locationFile,
      MIAO_HISTORY_CLI: bound.tools.history,
      MIAO_HISTORY_ROOT: bound.historyRoot,
      MIAO_NOTE: bound.note,
      MIAO_BODY: bodyPath,
      ...(toolLiveBody ? { MIAO_LIVE_BODY: toolLiveBody } : {})
    };
    return {
      location: bound,
      locationFile,
      mcpConfigFile,
      piExtension: piExtensionPath,
      env,
      root,
      liveBody,
      snapshot,
      nodeCommand,
      dispose
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

// Reuse only the escaped prose of long messages. All metadata, visibility and
// indices are read anew because an edit can be reverted or a file renamed.
const encodedText = new WeakMap<Message, { text: string; json: string }>();
function conversationJson(messages: readonly Message[], includePersonal = false): string {
  const rows: string[] = [];
  messages.forEach((message, index) => {
    const { personal, role, agent, text, status, editRecord, changes } = message;
    if (personal && !includePersonal) { encodedText.delete(message); return; }
    const meta = JSON.stringify({
      index, role, agent, status,
      edit: editRecord && { status: editRecord.status, reverted: editRecord.reverted },
      changes: changes?.map(({ kind, path, oldPath }) => ({ kind, path, oldPath }))
    });
    let cached = encodedText.get(message);
    if (cached?.text !== text) {
      cached = { text, json: JSON.stringify(text) };
      if (text.length >= 1024) encodedText.set(message, cached);
      else encodedText.delete(message);
    }
    rows.push(meta.slice(0, -1) + ',"text":' + cached.json + "}");
  });
  return "[" + rows.join(",") + "]";
}

/** Snapshot only this conversation's earlier dialogue for one CLI invocation. */
export async function bindConversation(
  request: { mcpConfigFile?: string; env?: NodeJS.ProcessEnv; piExtension?: string; commentThreadId?: string },
  messages: readonly Message[], historyTool: string, piExtension: string,
  readLatest?: () => Promise<string>,
  act?: (action: CommentAction) => Promise<unknown>
) {
  const config = request.mcpConfigFile
    ? JSON.parse(await readFile(request.mcpConfigFile, "utf8"))
    : { mcpServers: {} };
  const server = config.mcpServers["miao-history"] ??= {
    command: await resolveNodeCommand({ ...process.env, ...request.env }), args: [historyTool, "mcp"]
  };
  const root = await mkdtemp(path.join(os.tmpdir(), "miao-conversation-"));
  let stopReader: (() => void) | undefined;
  let stopActions: (() => void) | undefined;
  const dispose = () => {
    stopReader?.();
    stopReader = undefined;
    stopActions?.();
    stopActions = undefined;
    return rm(root, { recursive: true, force: true });
  };
  try {
    const conversation = path.join(root, "conversation.json");
    const mcpConfigFile = path.join(root, "mcp.json");
    if (readLatest && request.mcpConfigFile) {
      stopReader = await serveCurrentNote(conversation, readLatest).catch(error => {
        console.warn("MiaoObsidian: live note reader unavailable", error);
        return undefined;
      });
      if (stopReader && act) {
        stopActions = await serveTurnActions(conversation, act).catch(error => {
          console.warn("MiaoObsidian: comment action unavailable", error);
          return undefined;
        });
      }
    }
    server.args.push("--plugin", "--conversation", conversation);
    await writeFile(conversation, conversationJson(messages, !!request.commentThreadId));
    await writeFile(mcpConfigFile, JSON.stringify(config));
    return {
      mcpConfigFile, piExtension: request.piExtension ?? piExtension,
      env: {
        // Clear inherited bindings before the runtime overlays these onto its CLI environment.
        MIAO_LIVE_BODY: "", ...request.env,
        ...(!request.mcpConfigFile ? { MIAO_LOCATION: "", MIAO_NOTE: "", MIAO_BODY: "", MIAO_HISTORY_ROOT: "", MIAO_LIVE_BODY: "" } : {}),
        MIAO_PLUGIN: "1", MIAO_HISTORY_CLI: historyTool, MIAO_CONVERSATION: conversation
      },
      dispose
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

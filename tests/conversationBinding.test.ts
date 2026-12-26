import { execFileSync } from "node:child_process";
import { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { documentAnchor } from "../src/core/anchorEngine";
import { Comments } from "../src/core/comments";
import { docAgentRunner } from "../src/core/docAgentRunner";
import { message } from "../src/core/types";
import { bindConversation, prepareHistoryBinding } from "../src/runtime/historyBinding";

let root: string, cli: string;
const extension = path.resolve("miao-history-pi.js");
const cleanup: Array<{ dispose(): Promise<void> }> = [];
beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "miao-chat-test-"));
  cli = path.join(root, "history.cjs");
  await build({ entryPoints: ["src/cli/miao-history.ts"], outfile: cli, bundle: true, platform: "node", format: "cjs" });
});
afterAll(() => rm(root, { recursive: true, force: true }));
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(cleanup.splice(0).map(item => item.dispose()));
});

async function server(config: string) {
  return JSON.parse(await readFile(config, "utf8")).mcpServers["miao-history"];
}
const tool = "miao_conversation_history";
function ask(args: string[], ...calls: Record<string, unknown>[]) {
  const input = [{ method: "tools/list" }, ...calls.map(params => ({ method: "tools/call", params }))]
    .map((request, id) => JSON.stringify({ jsonrpc: "2.0", id, ...request }) + "\n").join("");
  return execFileSync(process.execPath, args, { input, encoding: "utf8" }).trim().split("\n").map(line => JSON.parse(line));
}
const page = (args = {}) => ({ name: tool, arguments: args });

it("isolates simultaneous chats, rejects path overrides and removes both files", async () => {
  const one = await bindConversation({}, [
    message("user", "first"),
    { ...message("assistant", "second"), agent: "pi", status: "done",
      segments: [{ type: "thinking", text: "hidden" }], changes: [{ kind: "modify", path: "n.md" }] }
  ], cli, extension);
  const two = await bindConversation({}, [message("user", "another chat")], cli, extension);
  cleanup.push(one, two);
  expect(await readFile(one.env.MIAO_CONVERSATION, "utf8")).not.toContain("hidden");
  const { args } = await server(one.mcpConfigFile);
  const [list, latest, prior, bad, wrong, forbidden] = ask(args, page({ limit: 1 }), page({ offset: 1 }),
    page({ path: two.env.MIAO_CONVERSATION }), page({ query: "another chat" }), { name: "miao_history_list" });
  expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual([
    "miao_history_list", "miao_history_show", "miao_history_restore", "miao_history_location", tool, "miao_note_read", "miao_comment", "miao_follow_up"
  ]);
  expect(JSON.parse(latest.result.content[0].text)).toMatchObject({
    messages: [{ text: "second", agent: "pi", status: "done", changes: [{ path: "n.md" }] }], nextOffset: 1
  });
  expect(JSON.parse(prior.result.content[0].text)).toMatchObject({ messages: [{ text: "first" }], nextOffset: null });
  expect(bad.error).toBeDefined();
  expect(forbidden.error).toBeDefined();
  expect(JSON.parse(wrong.result.content[0].text).messages).toEqual([]);
  await one.dispose();
  await expect(access(one.mcpConfigFile)).rejects.toThrow();
  await expect(access(one.env.MIAO_CONVERSATION)).rejects.toThrow();
  expect(ask((await server(two.mcpConfigFile)).args, page())[1].result.content[0].text).toContain("another chat");
});

it("keeps note tools available and pages through long escaped messages without losing text", async () => {
  const body = path.join(root, "body.md");
  await writeFile(body, "body");
  const note = await prepareHistoryBinding({ note: "n.md", files: { body }, tools: { history: cli }, historyRoot: root }, extension);
  cleanup.push(note);
  const text = "x".repeat(1023) + "🌲" + "\u0002".repeat(3200);
  const binding = await bindConversation(note, [message("user", text)], cli, extension);
  cleanup.push(binding);
  const { args } = await server(binding.mcpConfigFile);
  const [list, location] = ask(args, { name: "miao_history_location" });
  expect(list.result.tools).toHaveLength(8);
  expect(JSON.parse(location.result.content[0].text).note).toBe("n.md");
  expect((await server(note.mcpConfigFile)).args).not.toContain("--conversation");
  const found = ask(args, page({ query: "x🌲", limit: 1 }))[1].result.content[0].text;
  expect(JSON.parse(found).messages[0].text).toContain("x🌲");
  let result = "", offset: number | null = 0;
  while (offset !== null) {
    const raw = ask(args, page({ offset }))[1].result.content[0].text;
    expect(raw.length).toBeLessThanOrEqual(12000);
    const data = JSON.parse(raw);
    for (const part of data.messages) result += part.text;
    if (data.nextOffset !== null) expect(data.nextOffset).toBeGreaterThan(offset);
    offset = data.nextOffset;
  }
  expect(result).toBe(text);
  await binding.dispose();
  await access(note.mcpConfigFile);
});

it("registers the conversation through the Pi extension without an attached note", async () => {
  const binding = await bindConversation({}, [message("user", "match keyword")], cli, extension);
  cleanup.push(binding);
  for (const key of ["MIAO_NOTE", "MIAO_BODY", "MIAO_HISTORY_ROOT"]) vi.stubEnv(key, undefined);
  for (const [key, value] of Object.entries(binding.env)) vi.stubEnv(key, value);
  const registerMcpServer = vi.fn();
  const { default: register } = await import(binding.piExtension);
  register({ registerMcpServer });
  const args = registerMcpServer.mock.calls[0]![1].args;
  expect(ask(args, page({ query: "KEYWORD" }))[1].result.content[0].text).toContain("match keyword");
});

it("provides Pi ACP the same paged search via the bound CLI without a path parameter", async () => {
  const binding = await bindConversation({}, [
    message("user", "match old"), message("assistant", "miss"), message("user", "match new")
  ], cli, extension);
  cleanup.push(binding);
  const run = (args: string[], env: NodeJS.ProcessEnv = binding.env) =>
    execFileSync(process.execPath, [cli, "conversation", ...args], { encoding: "utf8", env, stdio: "pipe" });
  expect(JSON.parse(run([])).messages).toHaveLength(3);
  const result = run(["--query", "match", "--offset", "1", "--limit", "1"]);
  const mcp = ask((await server(binding.mcpConfigFile)).args, page({ query: "match", offset: 1, limit: 1 }));
  expect(result.trim()).toBe(mcp[1].result.content[0].text);
  expect(result).toContain("match old");
  expect(() => run(["--path", "another.json"])).toThrow();
  expect(() => run(["--limit", "21"])).toThrow();
  expect(() => run([], {})).toThrow("No conversation history is attached");
});

it("includes same-thread personal notes after an invite, without copying private images", async () => {
  const personal = { name: "private.png", path: "attachments/private.png" };
  const shared = { name: "shared.png", path: "attachments/shared.png" };
  for (const file of [personal, shared]) await writeFile(path.join(root, file.name), file.name);
  const turns: { files: string[]; context: string; handoff?: string; sessionId?: string; binding: Awaited<ReturnType<typeof bindConversation>> }[] = [];
  const runner = docAgentRunner(async (cwd, request, observer) => {
    const binding = await bindConversation(request, request.history ?? [], cli, extension);
    cleanup.push(binding);
    turns.push({ files: await readdir(cwd), context: await readFile(path.join(cwd, "context.json"), "utf8"),
      handoff: request.handoff, sessionId: request.sessionId, binding });
    observer.session(request.runtime!.agent);
    expect(request.prompt).toMatch(/^\[Comment on entire note\]\n\n(first|second|third)$/);
    observer.event({ type: "text", delta: "reply " + request.prompt.split("\n\n")[1] });
  }, file => path.join(root, path.basename(file)));
  const comments = new Comments({
    get: async () => ({ id: "n", threads: [] }), save: async () => {}, rename: vi.fn(), delete: vi.fn()
  }, { read: async () => "body", readTitle: async () => "note", update: vi.fn(), renameTitle: vi.fn() },
  runner, vi.fn(), vi.fn());
  const pi = { agent: "pi" as const, model: "", thinking: "" };
  try {
    await comments.open("note.md");
    comments.startDraft(documentAnchor());
    await comments.send("private annotation", [personal]);
    const thread = comments.threads[0]!;
    await comments.send("first", [shared], thread.id, pi);
    await comments.send("private again", [], thread.id);
    await comments.send("second", [], thread.id, { ...pi, agent: "codex" });
    await comments.send("third", [], thread.id, pi);
    expect(turns).toHaveLength(3);
    expect(thread.messages[0]).toMatchObject({ personal: true, attachments: [personal] });
    for (const turn of turns) {
      expect(turn.files).toContain(shared.name);
      expect(turn.files).not.toContain(personal.name);
      expect(turn.context + turn.handoff + await readFile(turn.binding.env.MIAO_CONVERSATION, "utf8")).toContain("private");
    }
    const last = turns[2]!;
    expect(last.sessionId).toBe("pi");
    expect(JSON.parse(last.handoff!).messages).toMatchObject([
      { index: 3, text: "private again" }, { index: 4, text: "second" }, { index: 5, text: "reply second" }
    ]);
    const { args } = await server(last.binding.mcpConfigFile);
    const [, newest, earlier, search] = ask(args, page({ limit: 2 }), page({ offset: 2 }), page({ query: "private" }));
    expect(JSON.parse(newest.result.content[0].text)).toMatchObject({
      messages: [{ index: 5, text: "reply second" }, { index: 4, text: "second" }], nextOffset: 2
    });
    expect(JSON.parse(earlier.result.content[0].text).messages.map((row: { text: string }) => row.text)).toEqual(
      expect.arrayContaining(["private again", "reply first"])
    );
    expect(JSON.parse(search.result.content[0].text).messages.map((row: { text: string }) => row.text)).toEqual(
      expect.arrayContaining(["private annotation", "private again"])
    );
  } finally { comments.dispose(); }
});

it("keeps tool schemas stable across turns and passes Pi location explicitly without stale fallback", async () => {
  const body = path.join(root, "staging.md");
  await writeFile(body, "body");
  const note = await prepareHistoryBinding({ note: "n.md", files: { body }, tools: { history: cli }, historyRoot: root }, extension);
  cleanup.push(note);
  const first = await bindConversation({}, [], cli, extension);
  const attached = await bindConversation(note, [message("user", "earlier")], cli, extension);
  const detached = await bindConversation({ env: note.env }, [message("user", "later")], cli, extension);
  cleanup.push(first, attached, detached);
  const [list, empty] = ask((await server(first.mcpConfigFile)).args, page());
  expect(JSON.parse(empty.result.content[0].text)).toEqual({ messages: [], nextOffset: null });
  const { default: register } = await import(extension);
  for (const binding of [attached, detached]) {
    for (const [key, value] of Object.entries(binding.env)) vi.stubEnv(key, value);
    const registerMcpServer = vi.fn();
    register({ registerMcpServer });
    const piArgs = registerMcpServer.mock.calls[0]![1].args;
    if (binding === attached) expect(piArgs[piArgs.indexOf("--location") + 1]).toBe(note.locationFile);
    else expect(piArgs).not.toContain("--location");
    vi.stubEnv("MIAO_LOCATION", "stale.json");
    for (const args of [piArgs, (await server(binding.mcpConfigFile)).args]) {
      const [tools, location] = ask(args, { name: "miao_history_location" });
      expect(tools.result.tools).toEqual(list.result.tools);
      if (binding === attached) expect(JSON.parse(location.result.content[0].text).note).toBe("n.md");
      else expect(location.error.message).toContain("No note is attached");
    }
  }
  expect(ask([cli, "mcp", "--conversation", first.env.MIAO_CONVERSATION])[0].result.tools).toEqual([list.result.tools.find((t: { name: string }) => t.name === tool)]);
});

it("refreshes mutable metadata, text and privacy even when message objects are reused", async () => {
  const row = message("assistant", "long".repeat(1000));
  row.changes = [{ kind: "modify", path: "old.md" }];
  row.editRecord = { base: "", status: "applied", reverted: false, autoMerged: false, addedLines: 0, removedLines: 0, diffLines: [] };
  const snapshot = async (prefix = false) => {
    const binding = await bindConversation({}, prefix ? [{ ...message("user", "secret"), personal: true }, row] : [row], cli, extension);
    cleanup.push(binding);
    return JSON.parse(await readFile(binding.env.MIAO_CONVERSATION, "utf8"));
  };
  expect((await snapshot())[0].index).toBe(0);
  row.changes[0]!.path = "new.md";
  row.editRecord.reverted = true;
  expect(await snapshot(true)).toMatchObject([{ index: 1, edit: { reverted: true }, changes: [{ path: "new.md" }] }]);
  row.text = '"edited"\n';
  expect((await snapshot())[0].text).toBe(row.text);
  row.personal = true;
  expect(await snapshot()).toEqual([]);
});

it("reads only the current bound editor on demand, leaving the staged draft intact", async () => {
  const { spawn } = await import("node:child_process");
  const body = path.join(root, "draft.md");
  await writeFile(body, "agent draft");
  const note = await prepareHistoryBinding({ note: "a.md", files: { body }, tools: { history: cli }, historyRoot: root }, extension);
  cleanup.push(note);
  let live = "old";
  const read = vi.fn(async () => live);
  const binding = await bindConversation(note, [], cli, extension, read);
  cleanup.push(binding);
  const { args } = await server(binding.mcpConfigFile);
  const call = (params = {}) => new Promise<any>((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: "pipe" });
    let data = "";
    child.stdout.on("data", chunk => data += chunk);
    child.on("error", reject);
    child.on("close", () => {
      try { resolve(JSON.parse(data)); } catch (err) { reject(err); }
    });
    child.stdin.end(JSON.stringify({ id: 1, method: "tools/call", params: { name: "miao_note_read", arguments: params } }) + "\n");
  });
  expect(read).not.toHaveBeenCalled();
  expect((await call({ path: "b.md" })).error).toBeDefined();
  live = "我刚刚写的开头";
  expect(JSON.parse((await call()).result.content[0].text)).toEqual({ note: "a.md", text: live, nextOffset: null });
  expect(JSON.parse((await call({ toolSummary: "Read bound Obsidian note" })).result.content[0].text))
    .toEqual({ note: "a.md", text: live, nextOffset: null });
  expect((await call({ toolSummary: "read", path: "b.md" })).error).toBeDefined();
  expect((await call({ toolSummary: { path: "b.md" } })).error).toBeDefined();
  live = "更新了";
  expect(JSON.parse((await call({ offset: 1 })).result.content[0].text).text).toBe("新了");
  expect(await readFile(body, "utf8")).toBe("agent draft");
  await binding.dispose();
  expect((await call()).error).toBeDefined();
  expect(read).toHaveBeenCalledTimes(3);
});

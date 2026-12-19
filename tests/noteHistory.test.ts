import { access, mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NoteHistory, SESSION_PROTOCOL, historyKey, showEntry } from "../src/core/noteHistory";
import { prepareHistoryBinding, mcpConfigDocument } from "../src/runtime/historyBinding";
import { isElectronRuntime, looksLikeNodeBinary, resolveNodeCommand } from "../src/runtime/nodeBinary";
import { piArguments } from "../src/runtime/piAdapter";
import { build as esbuild } from "esbuild";

function memoryStore() {
  const files = new Map<string, string>();
  return {
    files,
    store: {
      async read(notePath: string) {
        const raw = files.get(notePath);
        return raw ? JSON.parse(raw) : { notePath, base: "", entries: [] };
      },
      async write(notePath: string, file: { notePath: string; base: string; entries: unknown[] }) {
        files.set(notePath, JSON.stringify(file));
      }
    }
  };
}

describe("note history store", () => {
  it("stores incremental patches, lists summaries only, and survives a reload", async () => {
    const { store, files } = memoryStore();
    const history = new NoteHistory(store);
    const entry = await history.record("a.md", {
      engine: "pi", prompt: "画个图", source: "slash",
      before: "old\n", after: "old\nchart\n", location: { from: 4, to: 4 }
    });
    expect(entry.id).toBeTruthy();
    expect(await history.list("a.md")).toEqual([expect.objectContaining({
      id: entry.id, engine: "pi", prompt: "画个图", added: 1, removed: 0
    })]);
    expect(await history.list("b.md")).toEqual([]);
    const raw = JSON.parse(files.get("a.md")!);
    expect(raw.base).toBe("old\n");
    expect(raw.entries[0].patch).toBeTruthy();
    expect(raw.entries[0].before).toBeUndefined();
    expect(raw.entries[0].after).toBeUndefined();
    const reloaded = new NoteHistory(store);
    expect((await reloaded.get("a.md", entry.id))?.after).toBe("old\nchart\n");
    expect(files.has("a.md")).toBe(true);
    expect(SESSION_PROTOCOL).toBe(1);
    expect(historyKey("a.md")).toMatch(/^history\/[0-9a-f]{24}\.json$/);
    expect(historyKey("notes/" + "x".repeat(200) + ".md").length).toBeLessThan(80);
  });

  it("bridges external edits between tasks without listing them", async () => {
    const history = new NoteHistory(memoryStore().store);
    await history.record("n.md", {
      engine: "pi", prompt: "1", source: "chat", before: "a\n", after: "a\n1\n"
    });
    await history.record("n.md", {
      engine: "pi", prompt: "2", source: "chat", before: "a\n1\nhuman\n", after: "a\n1\nhuman\n2\n"
    });
    const listed = await history.list("n.md");
    expect(listed).toHaveLength(2);
    expect(listed.map(item => item.prompt)).toEqual(["2", "1"]);
  });

  it("previews restore with three-way merge without writing history", async () => {
    const { store, files } = memoryStore();
    const history = new NoteHistory(store);
    const entry = await history.record("n.md", {
      engine: "claude", prompt: "改第三节", source: "comment",
      before: "a\nb\nc\n", after: "a\nB\nc\n"
    });
    const beforeCount = JSON.parse(files.get("n.md")!).entries.length;
    const human = "a\nB\nc\nhuman\n";
    const result = await history.restore("n.md", entry.id, human);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.text).toBe("a\nb\nc\nhuman\n");
      expect(result.entry.source).toBe("restore");
    }
    expect(JSON.parse(files.get("n.md")!).entries).toHaveLength(beforeCount);
    const conflict = await history.restore("n.md", entry.id, "a\nX\nc\n");
    expect(conflict).toMatchObject({ ok: false, conflict: true });
    expect(JSON.parse(files.get("n.md")!).entries).toHaveLength(beforeCount);
  });

  it("isolates concurrent notes and serializes writes on one note", async () => {
    const history = new NoteHistory(memoryStore().store);
    await Promise.all([
      history.record("one.md", { engine: "pi", prompt: "1", source: "chat", before: "a", after: "a1" }),
      history.record("two.md", { engine: "codex", prompt: "2", source: "chat", before: "b", after: "b2" }),
      history.record("one.md", { engine: "claude", prompt: "3", source: "chat", before: "a1", after: "a13" })
    ]);
    expect(await history.list("one.md")).toHaveLength(2);
    expect(await history.list("two.md")).toHaveLength(1);
  });
});

describe("node binary for MCP", () => {
  it("rejects Electron/Obsidian execPath shapes", () => {
    expect(looksLikeNodeBinary("/Applications/Obsidian.app/Contents/MacOS/Obsidian")).toBe(false);
    expect(looksLikeNodeBinary("/path/to/Electron")).toBe(false);
    expect(looksLikeNodeBinary("/usr/local/bin/node")).toBe(true);
    expect(isElectronRuntime()).toBe(false);
  });

  it("under simulated Electron still resolves system node, never Obsidian execPath", async () => {
    const versions = process.versions as NodeJS.ProcessVersions & { electron?: string };
    const previous = versions.electron;
    versions.electron = "28.0.0";
    try {
      expect(isElectronRuntime()).toBe(true);
      const binary = await resolveNodeCommand({ PATH: "", HOME: os.homedir() });
      expect(looksLikeNodeBinary(binary)).toBe(true);
      expect(path.basename(binary).toLowerCase()).not.toBe("obsidian");
      expect(binary).not.toBe(process.execPath);
    } finally {
      if (previous === undefined) delete versions.electron;
      else versions.electron = previous;
    }
  });

  it("discovers system node on a lean GUI PATH", async () => {
    const binary = await resolveNodeCommand({ PATH: "/usr/bin:/bin", HOME: os.homedir() });
    expect(looksLikeNodeBinary(binary)).toBe(true);
    expect(binary.toLowerCase()).not.toContain("obsidian");
  });
});

describe("history tool binding", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });

  it("exposes MCP config and Pi extension args without system prompts", () => {
    const location = {
      note: "doc.md",
      files: { body: "/tmp/target.md" },
      tools: { history: "/plugin/miao-history.cjs" },
      historyRoot: "/plugin"
    };
    expect(mcpConfigDocument(location, "/usr/bin/node").mcpServers["miao-history"]).toEqual({
      command: "/usr/bin/node",
      args: [
        "/plugin/miao-history.cjs", "mcp", "--root", "/plugin", "--note", "doc.md", "--body", "/tmp/target.md"
      ]
    });
    expect(mcpConfigDocument(location, "/usr/bin/node", "/vault/doc.md").mcpServers["miao-history"].args)
      .toContain("--live");
    expect(piArguments({
      binary: "pi", cwd: "/", prompt: "恢复刚才的图", piExtension: "/plugin/miao-history-pi.js"
    })).toEqual(["-p", "--mode", "json", "--extension", "/plugin/miao-history-pi.js", "--", "恢复刚才的图"]);
    expect(showEntry({
      id: "x", at: 1, engine: "pi", prompt: "p", source: "slash", before: "a\n", after: "b\n"
    }).diffLines).toEqual([
      { kind: "remove", lines: ["a\n"] },
      { kind: "add", lines: ["b\n"] }
    ]);
  });

  it("does not prepend plugin dir to PATH and cleans temp on dispose", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "miao-bind-"));
    dirs.push(root);
    const body = path.join(root, "note.md");
    await writeFile(body, "hello\n");
    const binding = await prepareHistoryBinding({
      note: "note.md",
      files: { body },
      tools: { history: path.join(root, "miao-history.cjs") },
      historyRoot: root
    }, path.join(root, "ext.js"), { PATH: "/custom/bin", HOME: os.homedir() });
    dirs.push(binding.root);
    expect(binding.env.PATH).toBeUndefined();
    expect(binding.env.MIAO_BODY).toBe(body);
    expect(binding.nodeCommand.toLowerCase()).not.toContain("obsidian");
    await access(binding.locationFile);
    await binding.dispose();
    await expect(access(binding.root)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("stages vault restores onto a controlled copy with --live", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "miao-live-"));
    dirs.push(root);
    const live = path.join(root, "vault-note.md");
    await writeFile(live, "live body\n");
    const binding = await prepareHistoryBinding({
      note: "vault-note.md",
      files: { body: live },
      tools: { history: "/plugin/miao-history.cjs" },
      historyRoot: root
    }, "/plugin/ext.js", undefined, { liveBody: live });
    dirs.push(binding.root);
    expect(binding.liveBody).toBe(live);
    expect(binding.location.files.body).not.toBe(live);
    expect(await readFile(binding.location.files.body, "utf8")).toBe("live body\n");
    expect(binding.env.MIAO_LIVE_BODY).toBe(live);
    const mcp = JSON.parse(await readFile(binding.mcpConfigFile, "utf8"));
    expect(mcp.mcpServers["miao-history"].args).toEqual(expect.arrayContaining(["--live", live]));
    expect(mcp.mcpServers["miao-history"].args).toEqual(expect.arrayContaining(["--location", binding.locationFile]));
    expect(mcp.mcpServers["miao-history"].env).toEqual({ MIAO_LOCATION: binding.locationFile });
    expect(mcp.mcpServers["miao-history"].command).toBe(binding.nodeCommand);
    await binding.dispose();
  });

  it.each(["未保存\nbody", ""])("keeps the editor buffer private to the staging file (%j)", async snapshot => {
    const root = await mkdtemp(path.join(os.tmpdir(), "miao-editor-"));
    dirs.push(root);
    const live = path.join(root, "note.md");
    await writeFile(live, "disk");
    const anchor = { from: 0, to: snapshot.length, target: "body" };
    const binding = await prepareHistoryBinding({
      note: "note.md", files: { body: live }, anchor, tools: { history: "/plugin/miao-history.cjs" }, historyRoot: root
    }, "/plugin/ext.js", undefined, { liveBody: live, snapshot });
    dirs.push(binding.root);
    expect(binding.liveBody).toBe(live);
    expect(binding.snapshot).toBe(snapshot);
    expect(await readFile(binding.location.files.body, "utf8")).toBe(snapshot);
    expect(await readFile(live, "utf8")).toBe("disk");
    const location = JSON.parse(await readFile(binding.locationFile, "utf8"));
    expect(location).toEqual({ note: "note.md", files: { body: binding.location.files.body }, anchor,
      tools: { history: "/plugin/miao-history.cjs" }, historyRoot: root });
    const config = JSON.parse(await readFile(binding.mcpConfigFile, "utf8"));
    expect(config.mcpServers["miao-history"].args).not.toContain("--live");
    expect(binding.env.MIAO_LIVE_BODY).toBeUndefined();
    await binding.dispose();
  });

  it("embeds MIAO_LOCATION in mcp config so selection survives filtered process env", () => {
    const location = {
      note: "doc.md",
      files: { body: "/tmp/target.md" },
      anchor: { from: 2, to: 8, target: "body" },
      tools: { history: "/plugin/miao-history.cjs" },
      historyRoot: "/plugin"
    };
    const mcp = mcpConfigDocument(location, "/usr/bin/node", {
      locationFile: "/tmp/miao-location.json"
    }).mcpServers["miao-history"];
    expect(mcp.env).toEqual({ MIAO_LOCATION: "/tmp/miao-location.json" });
    expect(mcp.args).toEqual(expect.arrayContaining(["--location", "/tmp/miao-location.json"]));
  });
});

describe("miao-history CLI", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });

  async function buildCli() {
    const root = await mkdtemp(path.join(os.tmpdir(), "miao-history-cli-"));
    dirs.push(root);
    const outfile = path.join(root, "miao-history.cjs");
    await esbuild({
      entryPoints: [path.resolve("src/cli/miao-history.ts")],
      outfile, bundle: true, platform: "node", format: "cjs", logLevel: "silent"
    });
    return { root, outfile };
  }

  function run(cli: string, args: string[], env?: NodeJS.ProcessEnv) {
    return new Promise<{ code: number | null; stdout: string; stderr: string }>(resolve => {
      const child = spawn(process.execPath, [cli, ...args], { env: { ...process.env, ...env } });
      let stdout = "", stderr = "";
      child.stdout.on("data", chunk => { stdout += chunk; });
      child.stderr.on("data", chunk => { stderr += chunk; });
      child.on("close", code => resolve({ code, stdout, stderr }));
    });
  }

  function fsHistory(root: string) {
    return new NoteHistory({
      read: async notePath => {
        try { return JSON.parse(await readFile(path.join(root, historyKey(notePath)), "utf8")); }
        catch { return { notePath, base: "", entries: [] }; }
      },
      write: async (notePath, file) => {
        const target = path.join(root, historyKey(notePath));
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, JSON.stringify(file));
      }
    });
  }

  it("lists, shows, restores via CLI without recording, and respects conflicts", async () => {
    const { root, outfile } = await buildCli();
    const body = path.join(root, "body.md");
    const history = fsHistory(root);
    const entry = await history.record("note.md", {
      engine: "pi", prompt: "加图", source: "slash", before: "x\n", after: "x\nfig\n"
    });
    await writeFile(body, "x\nfig\nmore\n");
    const listed = await run(outfile, ["list", "--root", root, "--note", "note.md"]);
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.stdout)[0].id).toBe(entry.id);
    const shown = await run(outfile, ["show", "--root", root, "--note", "note.md", "--id", entry.id]);
    expect(JSON.parse(shown.stdout).added).toBe(1);
    const beforeEntries = JSON.parse(await readFile(path.join(root, historyKey("note.md")), "utf8")).entries.length;
    const restored = await run(outfile, [
      "restore", "--root", root, "--note", "note.md", "--id", entry.id, "--body", body
    ]);
    expect(JSON.parse(restored.stdout)).toMatchObject({ ok: true, changed: true });
    expect(await readFile(body, "utf8")).toBe("x\nmore\n");
    expect(JSON.parse(await readFile(path.join(root, historyKey("note.md")), "utf8")).entries)
      .toHaveLength(beforeEntries);
    await writeFile(body, "conflicted\n");
    const blocked = await run(outfile, [
      "restore", "--root", root, "--note", "note.md", "--id", entry.id, "--body", body
    ]);
    expect(JSON.parse(blocked.stdout)).toMatchObject({ ok: false, conflict: true });
    expect(await readFile(body, "utf8")).toBe("conflicted\n");
    expect(JSON.parse(await readFile(path.join(root, historyKey("note.md")), "utf8")).entries)
      .toHaveLength(beforeEntries);
  });

  it("stages restore to controlled body and never writes live vault path", async () => {
    const { root, outfile } = await buildCli();
    const live = path.join(root, "live.md");
    const stage = path.join(root, "stage.md");
    const history = fsHistory(root);
    const entry = await history.record("note.md", {
      engine: "pi", prompt: "t", source: "chat", before: "a\n", after: "a\nb\n"
    });
    await writeFile(live, "a\nb\nc\n");
    await writeFile(stage, "stale\n");
    const restored = await run(outfile, [
      "restore", "--root", root, "--note", "note.md", "--id", entry.id,
      "--body", stage, "--live", live
    ]);
    expect(JSON.parse(restored.stdout)).toMatchObject({ ok: true, changed: true, staged: true });
    expect(await readFile(live, "utf8")).toBe("a\nb\nc\n");
    expect(await readFile(stage, "utf8")).toBe("a\nc\n");
  });

  it("serves production-built MCP tools including location, without global config", async () => {
    const { root, outfile } = await buildCli();
    const body = path.join(root, "body.md");
    await writeFile(body, "hello\n");
    const history = fsHistory(root);
    await history.record("note.md", {
      engine: "codex", prompt: "hi", source: "chat", before: "a", after: "hello\n"
    });
    const binding = await prepareHistoryBinding({
      note: "note.md",
      files: { body },
      tools: { history: outfile },
      historyRoot: root
    }, path.resolve("miao-history-pi.js"));
    dirs.push(binding.root);
    const child = spawn(binding.nodeCommand, [
      outfile, "mcp", "--root", root, "--note", "note.md", "--body", body
    ], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...binding.env } });
    const readLine = () => new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("MCP read timeout")), 5000);
      const onData = (chunk: Buffer) => {
        const text = chunk.toString();
        if (text.includes("\n")) {
          clearTimeout(timer);
          child.stdout.off("data", onData);
          resolve(text.split("\n")[0]!);
        }
      };
      child.stdout.on("data", onData);
    });
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } }
    }) + "\n");
    expect(JSON.parse(await readLine()).result.serverInfo.name).toBe("miao-history");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
    const tools = JSON.parse(await readLine()).result.tools.map((tool: { name: string }) => tool.name);
    expect(tools).toEqual([
      "miao_history_list", "miao_history_show", "miao_history_restore", "miao_history_location"
    ]);
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "miao_history_list", arguments: {} }
    }) + "\n");
    const listed = JSON.parse(JSON.parse(await readLine()).result.content[0].text);
    expect(listed[0].prompt).toBe("hi");
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: { name: "miao_history_location", arguments: {} }
    }) + "\n");
    const location = JSON.parse(JSON.parse(await readLine()).result.content[0].text);
    expect(location.note).toBe("note.md");
    expect(location.files.body).toBe(body);
    expect(JSON.stringify(location)).not.toMatch(/请|prompt|system|developer/i);
    child.kill();
  });

  it("loads selection from --location when process env has no MIAO_LOCATION", async () => {
    const { root, outfile } = await buildCli();
    const body = path.join(root, "body.md");
    const locationFile = path.join(root, "location.json");
    await writeFile(body, "hello\n");
    const locationDoc = {
      note: "note.md",
      files: { body },
      anchor: { from: 1, to: 4, target: "body" },
      tools: { history: outfile },
      historyRoot: root
    };
    await writeFile(locationFile, JSON.stringify(locationDoc, null, 2));
    const leanEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR
    };
    delete leanEnv.MIAO_LOCATION;
    const child = spawn(process.execPath, [
      outfile, "mcp", "--root", root, "--note", "note.md", "--body", body, "--location", locationFile
    ], { stdio: ["pipe", "pipe", "pipe"], env: leanEnv });
    const readLine = () => new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("MCP read timeout")), 5000);
      const onData = (chunk: Buffer) => {
        const text = chunk.toString();
        if (text.includes("\n")) {
          clearTimeout(timer);
          child.stdout.off("data", onData);
          resolve(text.split("\n")[0]!);
        }
      };
      child.stdout.on("data", onData);
    });
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } }
    }) + "\n");
    expect(JSON.parse(await readLine()).result.serverInfo.name).toBe("miao-history");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "miao_history_location", arguments: {} }
    }) + "\n");
    const location = JSON.parse(JSON.parse(await readLine()).result.content[0].text);
    expect(location.anchor).toEqual({ from: 1, to: 4, target: "body" });
    expect(location.note).toBe("note.md");
    child.kill();
  });
});

// Silence unused vi in case tree-shaking drops imports in watch mode.
void vi;

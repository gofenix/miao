import path from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { PiRuntimeCatalog } from "../src/runtime/runtimeCatalog";
import { PiAdapter } from "../src/runtime/piAdapter";
import { RuntimeDiscovery } from "../src/runtime/runtimeDiscovery";
import { runTurn } from "../src/runtime/runTurn";
import { errorText, message } from "../src/core/types";
import type { RuntimeEvent, RuntimeObserver } from "../src/runtime/types";
export async function smoke(): Promise<void> {
  const cli = new RuntimeDiscovery();
  const catalog = new PiRuntimeCatalog();
  const cwd = path.resolve(".smoke/vault");
  const nextCwd = path.resolve(".smoke/other-vault");
  const sessionDir = path.resolve(".smoke/pi-sessions");
  await Promise.all([mkdir(cwd, { recursive: true }), mkdir(nextCwd, { recursive: true }), mkdir(sessionDir, { recursive: true })]);
  await writeFile(path.join(cwd, "check.txt"), "MIAO_OBSIDIAN_OK\n");
  await writeFile(path.join(nextCwd, "check.txt"), "MIAO_OTHER_CWD_OK\n");
  const count: Record<string, number> = {};
  try {
    const found = await cli.detect(process.argv[2] ?? "/opt/homebrew/bin/pi");
    console.log("Pi " + found.version + " · " + found.binary);
    const models = await catalog.load(found.binary, { env: found.env, refresh: true });
    if (!models.models.length) throw new Error("Real pi --list-models returned no parsed models.");
    console.log("Pi catalog: " + models.models.length + " models · " + models.models.filter(model => model.efforts.length).length + " with thinking");
    const pi = new PiAdapter(45_000);
    let answer = "", sessionId: string | undefined;
    function countEvent(event: RuntimeEvent) { count[event.type] = (count[event.type] ?? 0) + 1; }
    const observer: RuntimeObserver = {
      event(event) { countEvent(event); if (event.type === "text") answer += event.delta; },
      session(id) { sessionId = id; count.session = (count.session ?? 0) + 1; }
    };
    const request = { ...found, cwd, sessionDir, restrictTools: true };
    await pi.run({ ...request, prompt: "Use the read tool to read check.txt, then reply with its exact contents and nothing else." }, observer);
    if (!answer.includes("MIAO_OBSIDIAN_OK") || !sessionId || !count["tool-start"] || !count["tool-end"]) throw new Error("Expected text, session and tool round were not all observed.");
    answer = "";
    await pi.run({ ...request, sessionId, prompt: "Without using tools, repeat the exact token from your last answer." }, observer);
    if (!answer.includes("MIAO_OBSIDIAN_OK") || count.completed !== 2) throw new Error("Same-cwd session did not return the expected token.");
    console.log("Same-cwd session resume passed");

    const attempts: string[] = [];
    const result = await runTurn((turn, sink) => {
      attempts.push(turn.sessionId ? "resume" : "transcript");
      return pi.run({ ...request, ...turn, cwd: nextCwd }, {
        event(event) { countEvent(event); sink.event(event); },
        session(id) { count.session = (count.session ?? 0) + 1; sink.session(id); }
      });
    }, { sessionId, signal: new AbortController().signal, images: [], instructions: "",
      prompt: "Use the read tool to read check.txt in the current directory. Then repeat the token from the previous Pi answer and the token from this file." },
    [message("assistant", answer)], () => {});
    if (result.status !== "done" || !result.text.includes("MIAO_OBSIDIAN_OK") || !result.text.includes("MIAO_OTHER_CWD_OK")) {
      throw new Error(result.error ?? "Cross-cwd turn did not replay the conversation or read the new cwd.");
    }
    console.log("Cross-cwd transcript path: " + attempts.join(" → "));
    console.log("Decoded events " + JSON.stringify(count));
  } catch (error) {
    console.error("Smoke failed · " + errorText(error) + " · decoded events " + JSON.stringify(count));
    process.exitCode = 1;
  } finally { catalog.dispose(); cli.dispose(); }
}

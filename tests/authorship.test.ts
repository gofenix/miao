import { describe, expect, it, vi } from "vitest";
import { Authorship } from "../src/core/authorship";
import { vaultHistory } from "../src/core/noteRecovery";
import { PluginStorage } from "../src/core/storage";

const path = "A.md";
function setup() {
  const files = new Map<string, string>();
  const storage = new PluginStorage({
    exists: async name => files.has(name),
    read: async name => files.get(name)!,
    write: async (name, data) => { files.set(name, data); },
    remove: async name => { files.delete(name); },
    mkdir: async name => { files.set(name, ""); },
    writeBinary: async () => {}
  }, "plugin");
  const history = vaultHistory(storage);
  const report = vi.fn();
  const open = () => new Authorship(history, storage, report);
  const record = (before: string, after: string, engine: "pi" | "codex" = "pi", source: "comment" | "restore" = "comment") =>
    history.record(path, { before, after, engine, source, prompt: "ask" });
  return { files, open, record, history, report };
}

describe("paragraph authors", () => {
  it("projects bridge and restore patches without attributing unrelated text or changed EOLs", async () => {
    const { record, open, files } = setup();
    await record("old\r\nbody", "old\r\nPi\r\nbody");
    await record("external\nPi\nbody", "external\nPi\nbody\nCodex\n", "codex");
    const authors = open();
    await authors.load(path);
    expect(authors.authors(path, "new\nexternal\nPi\nbody\nCodex\n")).toEqual([undefined, undefined, "pi", undefined, "codex", undefined]);
    await record("external\nPi\nbody\nCodex\n", "external\nrestored\nbody\nCodex\n", "pi", "restore");
    authors.recorded(path);
    await authors.load(path);
    expect(authors.authors(path, "external\r\nrestored\r\nbody\r\nCodex\r\n")).toEqual([undefined, undefined, undefined, "codex", undefined]);
    await authors.dispose();
    expect([...files.keys()].some(name => name.includes("authors"))).toBe(false);
  });

  it("keeps input during async loading, then tracks alternating writers and persists only personal fingerprints", async () => {
    const { record, open, files, history, report } = setup();
    await record("old\nuntouched", "AI\nuntouched");
    const authors = open();
    const snapshot = vi.spyOn(history, "snapshot");
    const ready = authors.load(path);
    authors.edited(path, "AI\nprivate draft", [{ from: 1, to: 1 }]);
    await ready;
    expect(authors.authors(path, "AI\nprivate draft")).toEqual(["pi", "me"]);
    authors.edited(path, "human\nprivate draft", [{ from: 0, to: 0 }]);
    expect(authors.authors(path, "human\nprivate draft")).toEqual(["me", "me"]);
    await authors.load(path);
    expect(snapshot).toHaveBeenCalledTimes(1);
    await record("human\nprivate draft", "changed\nprivate draft", "codex");
    authors.recorded(path);
    await authors.load(path);
    expect(authors.authors(path, "changed\nprivate draft")).toEqual(["codex", "me"]);
    await authors.dispose();
    const saved = [...files.entries()].find(([name]) => name.includes("/authors/"))![1];
    expect(saved).not.toContain("private draft");
    expect(saved).not.toContain("changed");
    const again = open();
    await again.load(path);
    expect(again.authors(path, "inserted\nchanged\nprivate draft")).toEqual([undefined, "codex", "me"]);
    expect(again.authors(path, "inserted\nchanged\nexternal")).toEqual([undefined, "codex", undefined]);
    await again.dispose();
    expect(report).not.toHaveBeenCalled();
  });

  it("separates identical rows and keeps manual changes after a rename and restart", async () => {
    const { open, history, record } = setup();
    await record("top\nend", "top\nsame\nend");
    const authors = open();
    await authors.load(path);
    authors.authors(path, "top\nsame\nend");
    const text = "top\nsame\nsame\nend";
    authors.edited(path, text, [{ from: 1, to: 1 }]);
    expect(authors.authors(path, text)).toEqual([undefined, "me", "pi", undefined]);
    await authors.dispose();
    const again = open();
    await history.rename(path, "B.md");
    await again.rename(path, "B.md");
    await again.load("B.md");
    expect(again.authors("B.md", text)).toEqual([undefined, "me", "pi", undefined]);
    await again.remove("B.md");
    await again.load("B.md");
    expect(again.authors("B.md", text)).not.toContain("me");
    await again.dispose();
  });

  it("discards a pending fingerprint write when a note is deleted", async () => {
    const { open, files } = setup();
    const authors = open();
    authors.edited(path, "local", [{ from: 0, to: 0 }]);
    await authors.remove(path);
    await authors.dispose();
    expect(files.size).toBe(0);
  });
});

it("recovers unique moved paragraphs but does not transfer a repeated paragraph arbitrarily", async () => {
  const { record, open } = setup();
  const block = "one\ntwo\nthree\nfour";
  await record(block, block + "\nmoved\nduplicate\nduplicate", "codex");
  const authors = open();
  await authors.load(path);
  expect(authors.authors(path, "moved\nduplicate\n" + block)).toEqual(["codex", undefined, undefined, undefined, undefined, undefined]);
  await authors.dispose();
});

it("handles an early editor update, then undo of an edit over a known agent paragraph", async () => {
  const { record, open } = setup();
  const authors = open();
  await authors.load(path);
  authors.authors(path, "old");
  await record("old", "changed");
  expect(authors.authors(path, "changed")).toEqual([undefined]);
  authors.recorded(path);
  await authors.load(path);
  expect(authors.authors(path, "changed")).toEqual(["pi"]);
  authors.edited(path, "new", [{ from: 0, to: 0 }]);
  expect(authors.authors(path, "new")).toEqual(["me"]);
  expect(authors.authors(path, "changed")).toEqual(["pi"]);
  await authors.dispose();
});

it("does not evict other live panes during a publication cycle or allocate from malformed history offsets", async () => {
  const { record, history, open, report } = setup();
  await record("old", "changed");
  const broken = await history.snapshot(path);
  broken.entries[0]!.patch[0]!.from = Number.MAX_SAFE_INTEGER;
  const snapshot = vi.spyOn(history, "snapshot").mockResolvedValueOnce(broken);
  const authors = open();
  await authors.load(path);
  expect(report).toHaveBeenCalledTimes(1);
  const docs = Array.from({ length: 12 }, (_, i) => i + ".md");
  await Promise.all(docs.map(doc => authors.load(doc)));
  for (const doc of docs) expect(authors.authors(doc, "text")).toEqual([undefined]);
  expect(snapshot).toHaveBeenCalledTimes(13);
  await authors.dispose();
});

it("never replaces pending edits with another pane's stale preview", async () => {
  const { open } = setup();
  const authors = open();
  await authors.load(path);
  authors.edited(path, "fresh", [{ from: 0, to: 0 }]);
  expect(authors.authors(path, "old")).toEqual([undefined]);
  await authors.dispose();
  const again = open();
  await again.load(path);
  expect(again.authors(path, "fresh")).toEqual(["me"]);
  await again.dispose();
});

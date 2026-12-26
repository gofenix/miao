#!/usr/bin/env node
// Read explicit Pi session files in append order. Keep only counters between records.
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

const counts = () => ({ calls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, missingUsage: 0, zeroUsage: 0 });
const groups = { first: counts(), followUp: counts(), afterTool: counts(), other: counts() };
const report = { ...groups, malformed: 0 };
const weighted = new Map();
function observe(group, usage) {
  group.calls++;
  let missing = false, positive = false;
  for (const key of ["input", "cacheRead", "cacheWrite", "output"]) {
    if (Number.isSafeInteger(usage?.[key]) && usage[key] >= 0) {
      group[key] += usage[key];
      if (usage[key]) positive = true;
    } else missing = true;
  }
  if (missing) group.missingUsage++;
  else if (!positive) group.zeroUsage++;
  else {
    const stats = weighted.get(group) ?? { read: 0, total: 0 };
    stats.read += usage.cacheRead;
    stats.total += usage.input + usage.cacheRead + usage.cacheWrite;
    weighted.set(group, stats);
  }
}
function rate(read, total) {
  return total ? Math.round(read / total * 10000) / 100 : null;
}
async function summarize(file) {
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  let seenUser = false, next = report.other;
  for await (const line of lines) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); }
    catch { report.malformed++; continue; }
    if (entry?.type !== "message") continue;
    const role = entry.message?.role;
    if (role === "user") {
      next = seenUser ? report.followUp : report.first;
      seenUser = true;
    } else if (role === "toolResult") {
      if (next === report.other) next = report.afterTool;
    } else if (role === "assistant") {
      observe(next, entry.message.usage);
      next = report.other;
    }
  }
}

try {
  if (process.argv.length < 3) throw new Error();
  for (const file of process.argv.slice(2)) await summarize(file);
  let read = 0, total = 0;
  for (const group of Object.values(groups)) {
    const stats = weighted.get(group) ?? { read: 0, total: 0 };
    group.cacheHitPercent = rate(stats.read, stats.total);
    read += stats.read;
    total += stats.total;
  }
  report.cacheHitPercent = rate(read, total);
  console.log(JSON.stringify(report, null, 2));
} catch {
  // Do not expose file paths or malformed input via diagnostics.
  console.error("Provide a readable Pi session JSONL file.");
  process.exitCode = 1;
}

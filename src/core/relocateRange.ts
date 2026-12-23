import type { Range } from "./types";

export function relocateRange(written: string, live: string, range: Range): Range | undefined {
  if (written === live) return range;
  const { from, to } = range;
  if (from > to || to > written.length || from < 0) return;
  const deletion = from === to;
  const prior = from - (deletion ? 2 : 1);
  const start = prior < 0 ? 0 : written.lastIndexOf("\n", prior) + 1;
  const last = deletion ? to : to - 1;
  const end = written.indexOf("\n", last);
  const line = written.slice(start, end < 0 ? written.length : end);
  if (!line.trim()) return;
  const needle = "\n" + line + "\n";
  const source = "\n" + written + "\n", dest = "\n" + live + "\n";
  const hit = dest.indexOf(needle);
  if (hit < 0 || dest.indexOf(needle, hit + 1) >= 0 || source.indexOf(needle) !== source.lastIndexOf(needle)) return;
  const shift = hit - start;
  const result = { from: from + shift, to: to + shift };
  if (result.to > live.length || live.slice(result.from, result.to) !== written.slice(from, to)) return;
  return result;
}

import { tr } from "../i18n";
import { documentBlock, documentName } from "./quoteDraft";

export const DOCUMENT_LIMITS = { fileBytes: 128 * 1024, totalChars: 256 * 1024, count: 8 } as const;

const EXTENSIONS = ("md markdown mdx txt text log csv tsv json jsonl ndjson yaml yml toml ini conf xml html htm css " +
  "js mjs cjs ts tsx jsx py rb go rs java kt swift c h cpp hpp cs php sh sql tex org rst srt vtt").split(" ");
const SUPPORTED = new Set(EXTENSIONS);

export const CONTEXT_FILE_ACCEPT = "image/png,image/jpeg,image/webp,image/gif," + EXTENSIONS.map(ext => "." + ext).join(",");

const extensionOf = (name: string) => /\.([^./\\]+)$/.exec(name)?.[1]?.toLowerCase() ?? "";
const kb = (size: number) => Math.ceil(size / 1024) + " KB";

export const isDocumentFile = (file: File) => !file.type.startsWith("image/") && SUPPORTED.has(extensionOf(file.name));

export function splitFiles(files: ArrayLike<File> | null | undefined): { images: File[]; documents: File[] } {
  const images: File[] = [], documents: File[] = [];
  for (const file of Array.from(files ?? [])) (file.type.startsWith("image/") ? images : documents).push(file);
  return { images, documents };
}

function decode(bytes: Uint8Array, encoding: string): string | undefined {
  try { return new TextDecoder(encoding, { fatal: true }).decode(bytes); }
  catch { return undefined; }
}

function looksBinary(text: string): boolean {
  if (text.includes("\0")) return true;
  let control = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code < 32 && (code < 9 || code > 13) && code !== 27) || code === 127) control++;
  }
  return control > Math.max(2, text.length * 0.01);
}

export function decodeDocument(bytes: Uint8Array, name: string): string {
  const binary = () => new Error(tr(`「${name}」看起来是二进制文件，无法作为文本读取。`, `“${name}” looks like a binary file and can’t be read as text.`));
  if (/^(%PDF-|PK\x03\x04|\x89PNG|GIF8|\xFF\xD8\xFF|\x7FELF|\x1F\x8B|Rar!|7z\xBC\xAF|SQLite f|\xD0\xCF\x11\xE0)/.test(String.fromCharCode(...bytes.subarray(0, 8)))) throw binary();
  let text: string | undefined;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) text = decode(bytes, "utf-16le");
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) text = decode(bytes, "utf-16be");
  else {
    if (bytes.includes(0)) throw binary();
    text = decode(bytes, "utf-8");
    if (text === undefined) {
      const legacy = decode(bytes, "gb18030");
      if (legacy !== undefined && /\p{Script=Han}/u.test(legacy)) text = legacy;
    }
  }
  if (text === undefined) throw new Error(tr(`无法识别「${name}」的文字编码，请另存为 UTF-8 后再添加。`,
    `Couldn’t read the encoding of “${name}”. Save it as UTF-8 and add it again.`));
  if (looksBinary(text)) throw binary();
  return text.replace(/\r\n?/g, "\n");
}

export async function readDocument(file: File): Promise<string> {
  const name = file.name || tr("未命名文件", "Untitled file");
  const extension = extensionOf(name);
  if (!SUPPORTED.has(extension)) throw new Error(tr(`「${name}」不是可读取的文本文件。支持 Markdown、TXT、CSV、JSON 等文本格式。`,
    `“${name}” isn’t a readable text file. Use Markdown, TXT, CSV, JSON or another text format.`));
  if (file.size > DOCUMENT_LIMITS.fileBytes) throw new Error(tr(
    `「${name}」有 ${kb(file.size)}，单个文件不能超过 ${kb(DOCUMENT_LIMITS.fileBytes)}。`,
    `“${name}” is ${kb(file.size)}. Each file must be ${kb(DOCUMENT_LIMITS.fileBytes)} or smaller.`));
  let bytes: Uint8Array;
  try { bytes = new Uint8Array(await file.arrayBuffer()); }
  catch { throw new Error(tr(`无法读取「${name}」，文件可能已被移动或没有权限。`, `Couldn’t read “${name}”. It may have moved or be inaccessible.`)); }
  const text = decodeDocument(bytes, name);
  if (!text.trim()) throw new Error(tr(`「${name}」是空文件。`, `“${name}” is empty.`));
  return documentBlock(name, extension, text);
}

/** Read files into fenced blocks, reporting each failure and enforcing the draft's limits. */
export async function readDocuments(files: readonly File[], existing: readonly string[], report: (error: unknown) => void): Promise<string[]> {
  const kept = existing.filter(text => documentName(text));
  let total = kept.reduce((sum, text) => sum + text.length, 0);
  const added: string[] = [];
  for (const file of files) {
    try {
      if (kept.length >= DOCUMENT_LIMITS.count) throw new Error(tr(`最多添加 ${DOCUMENT_LIMITS.count} 个文件。`, `You can add up to ${DOCUMENT_LIMITS.count} files.`));
      const block = await readDocument(file);
      if (kept.includes(block)) throw new Error(tr(`「${file.name}」已经添加过了。`, `“${file.name}” is already added.`));
      if (total + block.length > DOCUMENT_LIMITS.totalChars) throw new Error(tr(
        `文件合计不能超过 ${kb(DOCUMENT_LIMITS.totalChars)}，「${file.name}」未添加。`,
        `Files can’t exceed ${kb(DOCUMENT_LIMITS.totalChars)} in total. “${file.name}” wasn’t added.`));
      total += block.length;
      kept.push(block);
      added.push(block);
    } catch (error) { report(error); }
  }
  return added;
}

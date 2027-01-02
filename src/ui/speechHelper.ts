import { tr } from "../i18n";
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, release } from "node:os";
import path from "node:path";

export type SpeechHelperSources = { speech?: string };
export type SpeechHelperHost = {
  platform?: NodeJS.Platform;
  arch?: string;
  osRelease?: string;
  home?: string;
  sources?: SpeechHelperSources;
};

declare const __MIAO_HELPERS__: { history?: string; pi?: string; speech?: string };

const MACHO_MAGIC_64 = 0xfeedfacf;
const CPU_TYPE_ARM64 = 0x0100000c;
const HELPER_NAME = "miao-speech";

function bundledSources(): SpeechHelperSources {
  try {
    return typeof __MIAO_HELPERS__ === "object" && __MIAO_HELPERS__ ? __MIAO_HELPERS__ : {};
  } catch {
    return {};
  }
}

function darwinMajor(osRelease: string): number {
  const major = Number.parseInt(osRelease, 10);
  return Number.isFinite(major) ? major : 0;
}

/** Decode the bundled helper only when it is a real arm64 Mach-O. */
export function decodeSpeechHelper(speech: string | undefined): Buffer | null {
  if (!speech) return null;
  let bytes: Buffer;
  try { bytes = Buffer.from(speech, "base64"); }
  catch { return null; }
  if (bytes.length < 8) return null;
  if (bytes.readUInt32LE(0) !== MACHO_MAGIC_64 || bytes.readUInt32LE(4) !== CPU_TYPE_ARM64) return null;
  if (bytes.toString("base64") !== speech.replace(/\s+/g, "")) return null;
  return bytes;
}

function resolve(host: SpeechHelperHost = {}) {
  return {
    platform: host.platform ?? process.platform,
    arch: host.arch ?? process.arch,
    osRelease: host.osRelease ?? release(),
    home: host.home ?? homedir(),
    sources: host.sources ?? bundledSources()
  };
}

/** Darwin 25+ (macOS 26+), Apple Silicon, and a helper embedded in this build. */
export function hasSpeechHelper(host: SpeechHelperHost = {}): boolean {
  const env = resolve(host);
  return env.platform === "darwin"
    && env.arch === "arm64"
    && darwinMajor(env.osRelease) >= 25
    && decodeSpeechHelper(env.sources.speech) !== null;
}

async function ensurePrivateDir(dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory() || (process.platform !== "win32" && (info.mode & 0o022))) {
    throw new Error(tr(
      `Miao 工具目录路径或权限异常：${dir}。请在终端执行 chmod 700 ${dir} 后重试。`,
      `Invalid Miao helper directory or permissions: ${dir}. Run chmod 700 ${dir} in your terminal and try again.`
    ));
  }
}

async function installHelper(file: string, bytes: Buffer) {
  const stat = await lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) {
    throw new Error(tr("Miao 工具文件路径异常：", "Invalid Miao helper path: ") + file);
  }
  if (stat && (await readFile(file)).equals(bytes)) {
    await chmod(file, 0o700);
    return;
  }
  const temp = file + "." + randomUUID();
  try {
    await writeFile(temp, bytes, { flag: "wx", mode: 0o700 });
    await rename(temp, file);
    await chmod(file, 0o700);
  } finally {
    await rm(temp, { force: true });
  }
  if (!(await readFile(file)).equals(bytes)) {
    throw new Error(tr("Miao 语音工具校验失败。", "Miao speech helper failed verification."));
  }
}

/**
 * Extract the plugin-bundled helper into the user-private helpers directory.
 * Never runs a vault copy, never downloads, and reuses a verified existing file.
 */
export async function speechHelperPath(host: SpeechHelperHost = {}): Promise<string> {
  const env = resolve(host);
  if (!hasSpeechHelper(env)) {
    throw new Error(tr(
      "当前环境不能使用内置 Apple 语音工具。",
      "The bundled Apple speech helper is not available in this environment."
    ));
  }
  const bytes = decodeSpeechHelper(env.sources.speech)!;
  const version = createHash("sha256").update(bytes).digest("hex");
  const base = path.join(env.home, ".config", "miao");
  const directory = path.join(base, "helpers", version);
  const helper = path.join(directory, HELPER_NAME);
  for (const dir of [base, path.dirname(directory), directory]) await ensurePrivateDir(dir);
  await installHelper(helper, bytes);
  return helper;
}

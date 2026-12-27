import { tr } from "../i18n";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

declare const __MIAO_HELPERS__: { history: string; pi: string };

// Stable paths let a resumed CLI session find the same tools. Never run a
// helper supplied by the vault, or trust an existing copy without checking it.
export function bundledHelpers(home = homedir(), sources = __MIAO_HELPERS__) {
  const version = createHash("sha256").update(sources.history).update("\0").update(sources.pi).digest("hex");
  const base = path.join(home, ".config", "miao");
  const directory = path.join(base, "helpers", version);
  const historyTool = path.join(directory, "miao-history.cjs");
  const piExtension = path.join(directory, "miao-history-pi.js");

  const historyBuf = Buffer.from(sources.history);
  const piBuf = Buffer.from(sources.pi);
  async function install(file: string, text: Buffer, mode: number) {
    const stat = await lstat(file).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error(tr("Miao 工具文件路径异常：", "Invalid Miao helper path: ") + file);
    if (stat && (await readFile(file)).equals(text)) return;
    const temp = file + "." + randomUUID();
    try {
      await writeFile(temp, text, { flag: "wx", mode });
      await rename(temp, file);
    } finally {
      await rm(temp, { force: true });
    }
  }

  async function ensure() {
    for (const dir of [base, path.dirname(directory), directory]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const info = await lstat(dir);
      if (!info.isDirectory() || (process.platform !== "win32" && (info.mode & 0o022))) {
        throw new Error(tr(
          `Miao 工具目录路径或权限异常：${dir}。请在终端执行 chmod 700 ${dir} 后重试。`,
          `Invalid Miao helper directory or permissions: ${dir}. Run chmod 700 ${dir} in your terminal and try again.`
        ));
      }
    }
    await Promise.all([install(historyTool, historyBuf, 0o700), install(piExtension, piBuf, 0o600)]);
  }
  return { historyTool, piExtension, ensure };
}

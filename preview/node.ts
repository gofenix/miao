// Browser preview uses simulated data only. Never access local files or note history.
function unavailable(): never {
  throw new Error("预览仅使用模拟数据，不支持读取本地文件或笔记历史。");
}
export function hasLocalVoice(): boolean { return false; }
export async function startVoiceRecording(): Promise<never> { return unavailable(); }
export { unavailable as readFile, unavailable as createHash };

/**
 * Pi extension: register the shared miao-history MCP server for this session only.
 * Paths come from env set by the plugin — never writes global mcp.json.
 * Inside Pi's Node process, process.execPath is that node (safe to reuse).
 */
export default function (pi) {
  const cli = process.env.MIAO_HISTORY_CLI;
  const root = process.env.MIAO_HISTORY_ROOT;
  const note = process.env.MIAO_NOTE;
  const body = process.env.MIAO_BODY;
  const conversation = process.env.MIAO_CONVERSATION;
  if (!cli || (!conversation && !(root && note && body))) return;
  const args = [cli, "mcp"];
  if (process.env.MIAO_PLUGIN === "1") args.push("--plugin");
  if (conversation) args.push("--conversation", conversation);
  if (root && note && body) {
    args.push("--root", root, "--note", note, "--body", body);
    if (process.env.MIAO_LOCATION) args.push("--location", process.env.MIAO_LOCATION);
    if (process.env.MIAO_LIVE_BODY) args.push("--live", process.env.MIAO_LIVE_BODY);
  }
  pi.registerMcpServer("miao-history", {
    command: process.execPath,
    args
  });
}

#!/usr/bin/env node
const prompt = process.argv.at(-1);
const show = value => console.log(JSON.stringify(value));
if (process.env.MIAO_TEST_STDERR) {
  const text = process.env.MIAO_TEST_STDERR;
  process.stderr.write(text.slice(0, 15));
  setTimeout(() => {
    process.stderr.write(text.slice(15));
    process.exitCode = 1;
  }, 20);
} else if (process.argv.includes("rpc")) {
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const frame = JSON.parse(line);
    show({ type: "response", command: frame.type, success: true, data: { sessionId: "sid" } });
    if (frame.type === "prompt") show({ type: "agent_start" });
    if (frame.type === "prompt" && frame.message === "slow-tool") {
      show({ type: "tool_execution_start", toolCallId: "tool", toolName: "read" });
      setTimeout(() => show({ type: "agent_end" }), 150);
    }
    if (frame.type === "prompt" && frame.message === "silent") {
      show({ type: "message_update", assistantMessageEvent: { type: "start" } });
    }
    if (frame.type === "steer") {
      show({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: frame.message } });
      show({ type: "agent_end" });
    }
  });
} else if (prompt === "--list-models" && process.env.MIAO_TEST_CATALOG === "overflow") {
  process.stdout.write("provider  model  context  thinking\nalpha     test   128k     yes\n");
  process.stderr.write(Buffer.alloc(4 * 1024 * 1024, 65));
  setInterval(() => {}, 10000);
} else if (prompt === "--list-models" && process.env.MIAO_TEST_CATALOG === "idle") {
  setInterval(() => {}, 10000);
} else if (prompt === "slow-tool" || prompt === "stuck-tool" || prompt === "slow-exit") {
  show({ type: "tool_execution_start", toolCallId: "r", toolName: "read" });
  if (prompt === "stuck-tool") setInterval(() => {}, 10000);
  else setTimeout(() => {
    if (prompt === "slow-exit") process.exitCode = 4;
    else show({ type: "turn_end", message: { stopReason: "stop" } });
  }, 150);
} else if (prompt === "slow-stop") {
  process.on("SIGTERM", () => setTimeout(() => process.exit(0), 100));
  show({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: String(process.pid) } });
  setInterval(() => {}, 10000);
} else if (prompt === "idle") {
  setInterval(() => {}, 10000);
} else if (prompt === "exit") {
  console.error("missing model");
  process.exitCode = 4;
} else if (prompt === "incomplete") {
  show({ type: "session", id: "test-session" });
} else if (prompt === "bad") {
  console.log("not JSON");
} else {
  show({ type: "session", id: "test-session" });
  show({ type: "tool_execution_start", toolCallId: "r", toolName: "read" });
  show({ type: "tool_execution_end", toolCallId: "r", result: "OK" });
  show({ type: "turn_end", message: { stopReason: "toolUse" } });
  show({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "ok" } });
  if (prompt === "late failure") process.exitCode = 9;
  process.stdout.write(JSON.stringify({ type: "turn_end", message: { stopReason: "stop" } }));
}

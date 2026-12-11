#!/usr/bin/env node
const prompt = process.argv.at(-1);
const show = value => console.log(JSON.stringify(value));
if (prompt === "--list-models" && process.env.MIAO_TEST_CATALOG === "overflow") {
  process.stdout.write("provider  model  context  thinking\nalpha     test   128k     yes\n");
  process.stderr.write(Buffer.alloc(4 * 1024 * 1024, 65));
  setInterval(() => {}, 10000);
} else if (prompt === "--list-models" && process.env.MIAO_TEST_CATALOG === "idle") {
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

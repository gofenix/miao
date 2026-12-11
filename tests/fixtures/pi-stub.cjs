#!/usr/bin/env node
const prompt = process.argv.at(-1);
const show = value => console.log(JSON.stringify(value));
if (prompt === "idle") {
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

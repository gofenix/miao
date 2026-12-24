import { describe, expect, it } from "vitest";
import { parsePiEvent } from "../src/runtime/piProtocol";
import { NDJSONBuffer } from "../src/runtime/ndjsonBuffer";
describe("PiProtocol", () => {
  it("translates session, visible text and thinking, ignoring unrelated frames", () => {
    expect(parsePiEvent({ type: "session", id: "sid" })).toEqual([{ type: "session", id: "sid" }]);
    expect(parsePiEvent({ type: "session" })).toEqual([]);
    expect(parsePiEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "猫" } })).toEqual([{ type: "text", delta: "猫" }]);
    expect(parsePiEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "h" } })).toEqual([{ type: "thinking", delta: "h" }]);
    expect(parsePiEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "" } })).toEqual([]);
    for (const frame of [null, [], "bad", { type: "message_update" }, { type: "agent_start" }]) expect(parsePiEvent(frame)).toEqual([]);
  });
  it("extracts tool fields, result text and duration", () => {
    expect(parsePiEvent({ type: "tool_execution_start", toolCallId: "a", toolName: "read", args: { path: "target.md" } }))
      .toEqual([{ type: "tool-start", id: "a", name: "read", target: "target.md", summary: '{"path":"target.md"}' }]);
    expect(parsePiEvent({ type: "tool_execution_end", toolCallId: "a", isError: true, durationMs: 200,
      result: { content: [{ type: "text", text: "not found" }, { type: "image", data: "not dumped" }] } }))
      .toEqual([{ type: "tool-end", id: "a", summary: "not found", failed: true, durationMs: 200 }]);
  });
  it("keeps complete write/edit payloads for verified undo, independently of the preview summary", () => {
    const content = "line\n".repeat(250);
    const write = parsePiEvent({ type: "tool_execution_start", toolCallId: "w", toolName: "write", args: { path: "note.md", content } })[0];
    expect(write).toMatchObject({ type: "tool-start", target: "note.md", mutation: { content } });
    if (write?.type === "tool-start") expect(JSON.parse(write.summary).content).toBe(content);
    const edits = [{ oldText: "foo", newText: "bar" }];
    const edit = parsePiEvent({ type: "tool_execution_start", toolCallId: "e", toolName: "edit", args: { path: "note.md", edits } })[0];
    expect(edit).toMatchObject({ target: "note.md", mutation: { edits } });
  });
  it("does not confuse a tool round with a completed answer", () => {
    expect(parsePiEvent({ type: "turn_end", message: { stopReason: "toolUse" } })).toEqual([]);
    expect(parsePiEvent({ type: "turn_end", toolResults: [{}] })).toEqual([]);
    expect(parsePiEvent({ type: "turn_end", message: { stopReason: "stop" } })).toEqual([{ type: "completed" }]);
    for (const stopReason of ["error", "aborted", "length"]) {
      expect(parsePiEvent({ type: "turn_end", message: { stopReason, errorMessage: "bad" } })).toEqual([{ type: "error", message: "bad" }]);
    }
    expect(parsePiEvent({ type: "error" })).toEqual([{ type: "error", message: "Pi 报告出错了。" }]);
    expect(parsePiEvent({ type: "turn_end", message: { stopReason: "length" } }))
      .toEqual([{ type: "error", message: "Pi 本轮输出被截断。" }]);
  });
});
describe("NDJSONBuffer", () => {
  it("joins binary UTF-8 splits and handles CRLF, blanks and trailing frames", () => {
    const frames: unknown[] = [];
    const buffer = new NDJSONBuffer(frame => frames.push(frame));
    const bytes = Buffer.from('{"text":"猫"}\r\n\n{"next":1}');
    for (const byte of bytes) buffer.push(Buffer.from([byte]));
    expect(frames).toEqual([{ text: "猫" }]);
    buffer.flush();
    expect(frames).toEqual([{ text: "猫" }, { next: 1 }]);
  });
  it("rejects oversized frames, malformed JSON and non-object frames", () => {
    const made = () => new NDJSONBuffer(() => {}, 8);
    const buffer = made();
    buffer.push(Buffer.from("aaaaaaaa"));
    expect(() => buffer.push(Buffer.from("b"))).toThrow("过长");
    expect(() => made().push(Buffer.from("xx\n"))).toThrow("不是有效数据");
    expect(() => made().push(Buffer.from("[1]\n"))).toThrow("格式不对");
  });
});

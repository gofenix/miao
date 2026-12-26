import { connect, createServer, type Socket } from "node:net";
import path from "node:path";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

// Same private turn directory and key as miao_note_read. The client never
// supplies a vault path, agent name, or note body — the plugin stamps those.
const LIMIT = 16_384;

function endpoint(conversation: string) {
  if (process.platform !== "win32") return path.join(path.dirname(conversation), "act.sock");
  return "\\\\.\\pipe\\miao-act-" + createHash("sha256").update(conversation).digest("hex");
}

function frame(payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

export type CommentAction = {
  follow?: "start" | "list" | "update" | "stop";
  context?: string;
  intervalHours?: number;
  trigger?: "once" | "daily" | "change";
  days?: number;
  limit?: number;
  id?: string;
  text: string;
  from?: number;
  to?: number;
  quote?: string;
  threadId?: string;
};

export async function serveTurnActions(
  conversation: string,
  act: (action: CommentAction) => Promise<unknown>
) {
  const secret = await readFile(path.join(path.dirname(conversation), "read.key"));
  const clients = new Set<Socket>();
  const server = createServer(socket => {
    clients.add(socket);
    socket.on("close", () => clients.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(10000, () => socket.destroy());
    let buf = Buffer.alloc(0);
    const fail = (message: string) => {
      try { socket.end(frame({ error: message })); } catch { socket.destroy(); }
    };
    socket.on("data", chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > 32 + 4 + LIMIT) { socket.destroy(); return; }
      if (buf.length < 36) return;
      const size = buf.readUInt32BE(32);
      if (size < 2 || size > LIMIT) { socket.destroy(); return; }
      if (buf.length < 36 + size) return;
      socket.removeAllListeners("data");
      if (!buf.subarray(0, 32).equals(secret)) { socket.destroy(); return; }
      let action: CommentAction;
      try { action = JSON.parse(buf.subarray(36, 36 + size).toString("utf8")) as CommentAction; }
      catch { fail("Invalid comment arguments."); return; }
      void act(action).then(result => socket.end(frame(result)), error => {
        fail(error instanceof Error ? error.message : String(error));
      });
    });
  });
  server.maxConnections = 4;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint(conversation), resolve);
  });
  return () => {
    server.close();
    for (const client of clients) client.destroy();
  };
}

export async function callTurnAction(conversation: string, action: CommentAction): Promise<unknown> {
  const key = await readFile(path.join(path.dirname(conversation), "read.key"));
  const body = frame(action);
  return new Promise((resolve, reject) => {
    const socket = connect(endpoint(conversation));
    const fail = () => { socket.destroy(); reject(new Error("Could not add the comment. Check whether a note is attached and the turn is still active.")); };
    socket.setTimeout(10000, fail);
    socket.once("connect", () => socket.write(Buffer.concat([key, body])));
    const chunks: Buffer[] = [];
    let size = 0;
    socket.on("data", chunk => {
      chunks.push(chunk as Buffer);
      const buf = Buffer.concat(chunks);
      if (buf.length < 4) return;
      size = buf.readUInt32BE(0);
      if (size < 2 || size > LIMIT) { fail(); return; }
      if (buf.length < 4 + size) return;
      try {
        const result = JSON.parse(buf.subarray(4, 4 + size).toString("utf8")) as { error?: string };
        if (result && typeof result === "object" && result.error) reject(new Error(result.error));
        else resolve(result);
      } catch { fail(); }
    });
    socket.on("error", fail);
    socket.on("end", () => { if (!size) fail(); });
  });
}

import { connect, createServer, type Socket } from "node:net";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

// The session directory is private and destroyed with the turn. No TCP port or
// user-supplied vault path. A client can only read the one bound editor.
function endpoint(conversation: string) {
  if (process.platform !== "win32") return path.join(path.dirname(conversation), "read.sock");
  return "\\\\.\\pipe\\miao-" + createHash("sha256").update(conversation).digest("hex");
}

export async function serveCurrentNote(conversation: string, read: () => Promise<string>) {
  const secret = randomBytes(32);
  await writeFile(path.join(path.dirname(conversation), "read.key"), secret, { mode: 0o600 });
  const clients = new Set<Socket>();
  const server = createServer(socket => {
    clients.add(socket);
    socket.on("close", () => clients.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(10000, () => socket.destroy());
    // A named pipe can be enumerated on Windows. Require the per-turn key
    // and accept only an offset, never a path. Page before crossing IPC.
    const request = () => {
      const data: Buffer | null = socket.read(40);
      if (!data) return;
      socket.off("readable", request);
      if (data.length !== 40) { socket.destroy(); return; }
      const offset = data.readDoubleBE(32);
      if (!data.subarray(0, 32).equals(secret) || !Number.isSafeInteger(offset) || offset < 0) {
        socket.destroy(); return;
      }
      void read().then(body => {
        let end = Math.min(body.length, offset + 32000);
        if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1]!)) end--;
        socket.end(JSON.stringify({ text: body.slice(offset, end), nextOffset: end < body.length ? end : null }));
      }, () => socket.end("{}"));
    };
    socket.on("readable", request);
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

export async function readCurrentNote(conversation: string, offset: number): Promise<{ text: string; nextOffset: number | null }> {
  const key = await readFile(path.join(path.dirname(conversation), "read.key"));
  const position = Buffer.alloc(8);
  position.writeDoubleBE(offset);
  return new Promise((resolve, reject) => {
    const socket = connect(endpoint(conversation));
    const fail = () => { socket.destroy(); reject(new Error("Could not read the current note. Check whether the note was moved or closed.")); };
    socket.setTimeout(10000, fail);
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.write(Buffer.concat([key, position])));
    let data = "";
    socket.on("data", chunk => { data += chunk; });
    socket.on("error", fail);
    socket.on("end", () => {
      try {
        const { text, nextOffset } = JSON.parse(data);
        if (typeof text === "string") resolve({ text, nextOffset });
        else fail();
      } catch { fail(); }
    });
  });
}

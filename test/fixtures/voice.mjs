import { once } from "node:events";
import { chmod, copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { WebSocketServer } from "ws";

export async function voiceFixture(t, onMessage) {
  const dir = await mkdtemp(join(tmpdir(), "pi-voice-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ffmpeg = join(dir, "ffmpeg");
  await copyFile(new URL("./ffmpeg.mjs", import.meta.url), ffmpeg);
  await chmod(ffmpeg, 0o755);

  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(() => {
    for (const socket of server.clients) socket.terminate();
    return new Promise((resolve) => server.close(resolve));
  });
  const connections = [];
  server.on("connection", (socket, request) => {
    const messages = [];
    connections.push({ url: request.url, headers: request.headers, messages });
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString());
      messages.push(message);
      onMessage(message, (event) => socket.send(JSON.stringify(event)));
    });
  });
  await once(server, "listening");
  const playback = join(dir, "playback.pcm");
  return {
    dir, connections, playback,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    env: { PATH: `${dir}${delimiter}${process.env.PATH}`, PI_VOICE_TEST_PLAYBACK: playback },
  };
}

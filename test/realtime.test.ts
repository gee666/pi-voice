import { test } from "node:test";
import assert from "node:assert/strict";

import { RealtimeVoiceSession, type RealtimeHandlers, type RealtimeSocket } from "../extensions/realtime.ts";

class FakeSocket implements RealtimeSocket {
  private handlers = new Map<string, Array<(...args: never[]) => void>>();
  sent: string[] = [];
  closed = false;

  on(event: string, callback: (...args: never[]) => void): void {
    const list = this.handlers.get(event) ?? [];
    list.push(callback);
    this.handlers.set(event, list);
  }

  emit(event: string, ...args: never[]): void {
    for (const cb of this.handlers.get(event) ?? []) cb(...args);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.emit("close", 1000, "" as never);
    }
  }

  // test helpers
  openNow(): void {
    this.emit("open");
  }

  sendJson(obj: Record<string, unknown>): void {
    this.emit("message", Buffer.from(JSON.stringify(obj)) as never);
  }

  failHandshake(status: number, body: string): void {
    const listeners = this.handlers.get("unexpected-response") ?? [];
    const response = new FakeHttpResponse(status, body);
    for (const cb of listeners) cb({} as never, response as never);
  }
}

class FakeHttpResponse {
  private handlers = new Map<string, Array<(...args: never[]) => void>>();
  statusCode: number;
  private body: string;
  private flushed = false;
  constructor(statusCode: number, body: string) {
    this.statusCode = statusCode;
    this.body = body;
  }
  on(event: string, callback: (...args: never[]) => void): void {
    const list = this.handlers.get(event) ?? [];
    list.push(callback);
    this.handlers.set(event, list);
    this.scheduleFlush();
  }
  private scheduleFlush(): void {
    if (this.flushed) return;
    this.flushed = true;
    queueMicrotask(() => {
      for (const cb of this.handlers.get("data") ?? []) cb(this.body as never);
      for (const cb of this.handlers.get("end") ?? []) cb(undefined as never);
    });
  }
  get bodyText(): string {
    return this.body;
  }
}

function makeHandlers(captured: Partial<Record<string, (...args: never[]) => void>> = {}): RealtimeHandlers {
  return captured;
}

async function connectWith(socket: FakeSocket, handlers: RealtimeHandlers, extra: Record<string, unknown> = {}) {
  const session = await RealtimeVoiceSession.connect({
    url: "wss://example.com/v1/realtime",
    token: "tok",
    model: "gpt-realtime-2",
    voice: "marin",
    instructions: "test instructions",
    wsFactory: () => socket,
    handlers,
    ...extra,
  });
  return session;
}

test("connect sends session.update with the full v1 payload", async () => {
  const socket = new FakeSocket();
  const connectPromise = connectWith(socket, {});
  socket.openNow();
  const session = await connectPromise;

  assert.equal(socket.sent.length, 1);
  const msg = JSON.parse(socket.sent[0]);
  assert.equal(msg.type, "session.update");
  assert.equal(msg.session.type, "realtime");
  assert.equal(msg.session.instructions, "test instructions");
  assert.deepEqual(msg.session.output_modalities, ["audio"]);
  assert.equal(msg.session.audio.input.format.type, "audio/pcm");
  assert.equal(msg.session.audio.input.format.rate, 24000);
  assert.equal(msg.session.audio.input.transcription.model, "gpt-4o-transcribe");
  assert.equal(msg.session.audio.input.turn_detection.type, "server_vad");
  assert.equal(msg.session.audio.output.voice, "marin");
  assert.equal(session.isOpen(), true);
  session.close();
});

test("connect respects output modalities and voice options", async () => {
  const socket = new FakeSocket();
  const connectPromise = connectWith(socket, {}, { outputModalities: ["text"], voice: "cedar", transcriptionModel: "whisper-x" });
  socket.openNow();
  const session = await connectPromise;
  const msg = JSON.parse(socket.sent[0]);
  assert.deepEqual(msg.session.output_modalities, ["text"]);
  assert.equal(msg.session.audio.output.voice, "cedar");
  assert.equal(msg.session.audio.input.transcription.model, "whisper-x");
  session.close();
});

test("model query param is appended to the URL", async () => {
  let seenUrl = "";
  const socket = new FakeSocket();
  const connectPromise = RealtimeVoiceSession.connect({
    url: "wss://example.com/v1/realtime",
    token: "tok",
    model: "voice-model-9",
    voice: "marin",
    instructions: "x",
    wsFactory: (url) => {
      seenUrl = url;
      return socket;
    },
  });
  socket.openNow();
  await connectPromise;
  assert.equal(seenUrl, "wss://example.com/v1/realtime?model=voice-model-9");
});

test("handshake failure rejects with status and body", async () => {
  const socket = new FakeSocket();
  const connectPromise = connectWith(socket, {});
  socket.failHandshake(401, "bad token");
  await assert.rejects(connectPromise, /HTTP 401/);
  await assert.rejects(Promise.resolve().then(() => connectPromise), /bad token/);
});

test("connect timeout rejects", async () => {
  const socket = new FakeSocket();
  const connectPromise = connectWith(socket, {}, { connectTimeoutMs: 30 });
  // Never opens; timer fires.
  await assert.rejects(connectPromise, /timed out/i);
});

test("close before open rejects", async () => {
  const socket = new FakeSocket();
  const connectPromise = connectWith(socket, {});
  socket.emit("close", 1006, "" as never);
  await assert.rejects(connectPromise, /closed before opening|error/i);
});

test("dispatches transcript, audio, speech, and error events", async () => {
  const events: string[] = [];
  const audioChunks: Buffer[] = [];
  const handlers: RealtimeHandlers = {
    onUserTranscriptDelta: (t) => events.push(`user-delta:${t}`),
    onUserTranscriptDone: (t) => events.push(`user-done:${t}`),
    onAssistantTranscriptDelta: (t) => events.push(`asst-delta:${t}`),
    onAssistantTranscriptDone: (t) => events.push(`asst-done:${t}`),
    onAudioChunk: (pcm) => audioChunks.push(pcm),
    onSpeechStarted: () => events.push("speech-started"),
    onSpeechStopped: () => events.push("speech-stopped"),
    onResponseDone: () => events.push("response-done"),
    onError: (m) => events.push(`error:${m}`),
    onClosed: (code) => events.push(`closed:${code}`),
  };
  const socket = new FakeSocket();
  const connectPromise = connectWith(socket, handlers);
  socket.openNow();
  const session = await connectPromise;
  socket.sent.length = 0;

  const pcmBytes = Buffer.from([1, 2, 3, 4]);
  socket.sendJson({ type: "conversation.item.input_audio_transcription.delta", delta: "hello" });
  socket.sendJson({ type: "conversation.item.input_audio_transcription.completed", transcript: "hello there" });
  socket.sendJson({ type: "response.output_audio_transcript.delta", delta: "Hi " });
  socket.sendJson({ type: "response.output_audio_transcript.done", transcript: "Hi there" });
  socket.sendJson({ type: "response.output_audio.delta", delta: pcmBytes.toString("base64") });
  socket.sendJson({ type: "input_audio_buffer.speech_started" });
  socket.sendJson({ type: "input_audio_buffer.speech_stopped" });
  socket.sendJson({ type: "response.done" });
  socket.sendJson({ type: "error", error: { message: "boom" } });
  socket.emit("close", 1000, "" as never);

  assert.deepEqual(events, [
    "user-delta:hello",
    "user-done:hello there",
    "asst-delta:Hi ",
    "asst-done:Hi there",
    "speech-started",
    "speech-stopped",
    "response-done",
    "error:boom",
    "closed:1000",
  ]);
  assert.deepEqual(audioChunks, [pcmBytes]);
  assert.equal(session.getLastError(), "boom");
});

test("sayText sends item.create then response.create", async () => {
  const socket = new FakeSocket();
  const connectPromise = connectWith(socket, {});
  socket.openNow();
  const session = await connectPromise;
  socket.sent.length = 0;

  session.sayText("Read this aloud.");
  assert.equal(socket.sent.length, 2);
  const item = JSON.parse(socket.sent[0]);
  assert.equal(item.type, "conversation.item.create");
  assert.equal(item.item.role, "user");
  assert.equal(item.item.content[0].text, "Read this aloud.");
  assert.equal(JSON.parse(socket.sent[1]).type, "response.create");
  session.close();
});

test("sendAudio base64-encodes PCM and skips empty buffers", async () => {
  const socket = new FakeSocket();
  const connectPromise = connectWith(socket, {});
  socket.openNow();
  const session = await connectPromise;
  socket.sent.length = 0;

  const pcm = Buffer.from([10, 20, 30]);
  session.sendAudio(pcm);
  session.sendAudio(Buffer.alloc(0));
  assert.equal(socket.sent.length, 1);
  const msg = JSON.parse(socket.sent[0]);
  assert.equal(msg.type, "input_audio_buffer.append");
  assert.equal(msg.audio, pcm.toString("base64"));
  session.close();
});

test("close is idempotent and send after close is a no-op", async () => {
  const socket = new FakeSocket();
  const connectPromise = connectWith(socket, {});
  socket.openNow();
  const session = await connectPromise;
  session.close();
  session.close(); // no throw
  socket.sent.length = 0;
  session.sendAudio(Buffer.from([1]));
  session.sayText("x");
  assert.equal(socket.sent.length, 0);
  assert.equal(session.isOpen(), false);
});

test("malformed messages are ignored", async () => {
  const events: string[] = [];
  const socket = new FakeSocket();
  const connectPromise = connectWith(socket, { onSpeechStarted: () => events.push("started") });
  socket.openNow();
  const session = await connectPromise;
  socket.emit("message", "not json {{{" as never);
  socket.emit("message", Buffer.from(JSON.stringify({ type: "unknown.event" })) as never);
  socket.emit("message", Buffer.from(JSON.stringify({ type: "input_audio_buffer.speech_started" })) as never);
  assert.deepEqual(events, ["started"]);
  session.close();
});

void makeHandlers;
test("commitInput sends input_audio_buffer.commit; commit events dispatch; empty-commit error is not surfaced", async () => {
  const events: string[] = [];
  const socket = new FakeSocket();
  const connectPromise = connectWith(socket, {
    onInputCommitted: () => events.push("committed"),
    onUserTranscriptFailed: (m) => events.push(`failed:${m}`),
    onEmptyCommit: () => events.push("empty"),
    onError: (m) => events.push(`error:${m}`),
  });
  socket.openNow();
  const session = await connectPromise;
  socket.sent.length = 0;

  session.commitInput();
  assert.deepEqual(socket.sent.map((s) => JSON.parse(s).type), ["input_audio_buffer.commit"]);

  socket.sendJson({ type: "input_audio_buffer.committed" });
  socket.sendJson({ type: "conversation.item.input_audio_transcription.failed", error: { message: "nope" } });
  socket.sendJson({ type: "error", error: { code: "input_audio_buffer_commit_empty", message: "Error committing input audio buffer: buffer too small." } });
  assert.deepEqual(events, ["committed", "failed:nope", "empty"]);
  assert.equal(session.getLastError(), undefined);
  session.close();
});

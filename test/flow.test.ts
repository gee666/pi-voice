import { test } from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_CONFIG, type PiVoiceConfig } from "../extensions/config.ts";
import { VoiceController, type PlayerLike, type RecorderLike, type SessionLike, type VoiceFlowDeps } from "../extensions/voice-flow.ts";
import type { RealtimeHandlers } from "../extensions/realtime.ts";

class FakeSession implements SessionLike {
  audioSent: Buffer[] = [];
  spokenTexts: string[] = [];
  closed = false;
  handlers: RealtimeHandlers;
  constructor(handlers: RealtimeHandlers) {
    this.handlers = handlers;
  }
  sendAudio(pcm: Buffer): void { this.audioSent.push(pcm); }
  sayText(text: string): void { this.spokenTexts.push(text); }
  close(): void { this.closed = true; }
  isOpen(): boolean { return !this.closed; }
}

class FakeRecorder implements RecorderLike {
  stopped = false;
  onChunk!: (pcm: Buffer) => void;
  stop(): void { this.stopped = true; }
}

class FakePlayer implements PlayerLike {
  written: Buffer[] = [];
  ended = false;
  stopped = false;
  private resolveDone!: () => void;
  private donePromise = new Promise<void>((resolve) => { this.resolveDone = resolve; });
  write(pcm: Buffer): void { this.written.push(pcm); }
  endInput(): void { this.ended = true; this.resolveDone(); }
  done(): Promise<void> { return this.donePromise; }
  stop(): void { this.stopped = true; this.resolveDone(); }
}

interface FakeDeps {
  deps: VoiceFlowDeps;
  notifications: Array<{ message: string; level?: string }>;
  widgets: Array<string[] | undefined>;
  statuses: Array<string | undefined>;
  pastes: string[];
  sessions: FakeSession[];
  recorders: FakeRecorder[];
  players: FakePlayer[];
  modelCalls: Array<{ systemPrompt: string; userInput: string }>;
  connectOptions: Array<Record<string, unknown>>;
  setAuth(auth: { apiKey?: string } | undefined): void;
  setModel(model: unknown): void;
}

function makeDeps(configOverrides: Partial<PiVoiceConfig> = {}): FakeDeps {
  const notifications: FakeDeps["notifications"] = [];
  const widgets: FakeDeps["widgets"] = [];
  const statuses: FakeDeps["statuses"] = [];
  const pastes: string[] = [];
  const sessions: FakeSession[] = [];
  const recorders: FakeRecorder[] = [];
  const players: FakePlayer[] = [];
  const modelCalls: FakeDeps["modelCalls"] = [];
  const connectOptions: FakeDeps["connectOptions"] = [];

  let authResult: { apiKey?: string } | undefined = { apiKey: "***" };
  let modelResult: unknown = { provider: "openai-codex", model: "gpt-6-luna", content: [{ type: "text", text: "CLEANED RESULT" }] };

  const config: PiVoiceConfig = { ...DEFAULT_CONFIG, ...configOverrides };

  const deps: VoiceFlowDeps = {
    config,
    registry: {
      async getProviderAuth() { return authResult === undefined ? undefined : { auth: authResult, source: "test" }; },
      find(_provider, _id) { return modelResult === null ? undefined : { id: _id }; },
      async complete(_model, context) {
        const ctx = context as { systemPrompt?: string; messages?: Array<{ content?: Array<{ text?: string }> }> };
        modelCalls.push({
          systemPrompt: ctx.systemPrompt ?? "",
          userInput: ctx.messages?.[0]?.content?.[0]?.text ?? "",
        });
        return modelResult;
      },
    },
    ui: {
      notify: (message, level) => notifications.push({ message, level }),
      setWidget: (lines) => widgets.push(lines),
      setStatus: (text) => statuses.push(text),
      paste: (text) => pastes.push(text),
    },
    async connectSession(options) {
      connectOptions.push(options as Record<string, unknown>);
      const session = new FakeSession(options.handlers);
      sessions.push(session);
      return session;
    },
    async startRecorder(options) {
      const recorder = new FakeRecorder();
      recorder.onChunk = options.onChunk;
      recorders.push(recorder);
      return recorder;
    },
    async startPlayer() {
      const player = new FakePlayer();
      players.push(player);
      return player;
    },
    extractText(message) {
      const content = (message as { content?: Array<{ type: string; text: string }> })?.content ?? [];
      return content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
    },
  };

  return {
    deps,
    notifications,
    widgets,
    statuses,
    pastes,
    sessions,
    recorders,
    players,
    modelCalls,
    connectOptions,
    setAuth(auth) { authResult = auth; },
    setModel(model) { modelResult = model; },
  };
}

function latestNotification(fake: FakeDeps): { message: string; level?: string } | undefined {
  return fake.notifications[fake.notifications.length - 1];
}

function lastWidget(fake: FakeDeps): string[] | undefined {
  return fake.widgets[fake.widgets.length - 1];
}

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- prompt mode

test("prompt: dictation flows to formatting model and result is pasted", async () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);

  await controller.startPrompt();
  assert.equal(controller.isActive, true);
  assert.equal(fake.sessions.length, 1);
  assert.deepEqual(fake.connectOptions[0].outputModalities, ["text"]);
  assert.deepEqual(lastWidget(fake)?.[0], "🎙️ Listening — speak now");
  assert.match(lastWidget(fake)?.[1] ?? "", /Press Enter to stop/);
  assert.match(lastWidget(fake)?.[1] ?? "", /30s of silence/);

  // Simulate microphone audio going to the session.
  fake.recorders[0].onChunk(Buffer.from([1, 2, 3]));
  assert.equal(fake.sessions[0].audioSent.length, 1);

  // Simulate the user speaking; transcription arrives.
  const handlers = fake.sessions[0].handlers;
  handlers.onSpeechStarted?.();
  handlers.onUserTranscriptDelta?.("um buy milk and ");
  handlers.onUserTranscriptDelta?.("eggs please");

  // Enter stops listening and triggers formatting.
  controller.handleEnter();
  await tick(30);

  assert.equal(fake.modelCalls.length, 1);
  assert.match(fake.modelCalls[0].userInput, /buy milk and eggs please/);
  assert.match(fake.modelCalls[0].systemPrompt, /paragraph/i);
  assert.deepEqual(fake.pastes, ["CLEANED RESULT"]);
  assert.equal(controller.isActive, false);
  assert.equal(fake.widgets[fake.widgets.length - 1], undefined);
  assert.equal(fake.statuses[fake.statuses.length - 1], undefined);
  assert.equal(fake.recorders[0].stopped, true);
  assert.equal(fake.sessions[0].closed, true);
});

test("prompt: completed transcript segments win over raw deltas", async () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();

  const handlers = fake.sessions[0].handlers;
  handlers.onUserTranscriptDelta?.("partial stuff ");
  handlers.onUserTranscriptDone?.("buy milk and eggs");

  controller.handleEnter();
  await tick(30);

  assert.match(fake.modelCalls[0].userInput, /buy milk and eggs/);
  assert.doesNotMatch(fake.modelCalls[0].userInput, /partial stuff/);
});

test("prompt: silence watchdog auto-stops after max wait", async () => {
  const fake = makeDeps({ maxWaitSeconds: 0.1 });
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();

  const handlers = fake.sessions[0].handlers;
  handlers.onUserTranscriptDelta?.("hello");
  await tick(50); // activity resets nothing yet; still within window? 50ms < 100ms
  await tick(300); // watchdog fires

  assert.equal(controller.isActive, false);
  // Nothing was heard beyond the delta; finalizer used the delta text.
  assert.equal(fake.modelCalls.length, 1);
  assert.match(fake.modelCalls[0].userInput, /hello/);
  assert.deepEqual(fake.pastes, ["CLEANED RESULT"]);
});

test("prompt: empty transcript notifies and skips the model", async () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  controller.handleEnter();
  await tick(30);

  assert.equal(fake.modelCalls.length, 0);
  assert.deepEqual(fake.pastes, []);
  assert.match(latestNotification(fake)?.message ?? "", /didn't catch anything/i);
  assert.equal(controller.isActive, false);
});

test("prompt: missing summary model falls back to raw transcript", async () => {
  const fake = makeDeps();
  fake.setModel(null);
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  fake.sessions[0].handlers.onUserTranscriptDone?.("raw spoken words");
  controller.handleEnter();
  await tick(30);

  assert.deepEqual(fake.pastes, ["raw spoken words"]);
  assert.match(latestNotification(fake)?.message ?? "", /not found/i);
  assert.equal(latestNotification(fake)?.level, "warning");
});

test("prompt: failing summary model falls back to raw transcript", async () => {
  const fake = makeDeps();
  const controller = new VoiceController({
    ...fake.deps,
    registry: {
      ...fake.deps.registry,
      async complete() { throw new Error("model down"); },
    },
  });
  await controller.startPrompt();
  fake.sessions[0].handlers.onUserTranscriptDone?.("some dictation");
  controller.handleEnter();
  await tick(30);

  assert.deepEqual(fake.pastes, ["some dictation"]);
  assert.match(latestNotification(fake)?.message ?? "", /model down/);
});

test("prompt: missing provider token warns and does not connect", async () => {
  const fake = makeDeps();
  fake.setAuth(undefined);
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();

  assert.equal(fake.sessions.length, 0);
  assert.equal(controller.isActive, false);
  assert.match(latestNotification(fake)?.message ?? "", /Voice provider not found/);
  assert.equal(latestNotification(fake)?.level, "warning");
});

test("prompt: recorder failure cleans up and reports", async () => {
  const fake = makeDeps();
  const controller = new VoiceController({
    ...fake.deps,
    async startRecorder() { throw new Error("no mic"); },
  });
  await controller.startPrompt();

  assert.match(latestNotification(fake)?.message ?? "", /no mic/);
  assert.equal(controller.isActive, false);
  assert.equal(fake.sessions[0].closed, true);
});

test("prompt: connection failure reports and cleans up", async () => {
  const fake = makeDeps();
  const controller = new VoiceController({
    ...fake.deps,
    async connectSession() { throw new Error("handshake failed"); },
  });
  await controller.startPrompt();

  assert.match(latestNotification(fake)?.message ?? "", /handshake failed/);
  assert.equal(controller.isActive, false);
});

// ------------------------------------------------------------------ read mode

test("read: speaks the text, plays audio, drains on response done", async () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  const readPromise = controller.startRead("The final answer is 42.");

  await tick(20);
  assert.equal(fake.players.length, 1);
  assert.equal(fake.sessions.length, 1);
  assert.deepEqual(fake.connectOptions[0].outputModalities, ["audio"]);
  assert.deepEqual(fake.sessions[0].spokenTexts, ["The final answer is 42."]);
  assert.deepEqual(lastWidget(fake), ["🔊 Reading aloud — press Escape to stop"]);

  const handlers = fake.sessions[0].handlers;
  handlers.onAudioChunk?.(Buffer.from([9, 9]));
  handlers.onResponseDone?.();

  await readPromise;
  assert.deepEqual(fake.players[0].written, [Buffer.from([9, 9])]);
  assert.equal(fake.players[0].ended, true);
  assert.equal(controller.isActive, false);
  assert.equal(fake.widgets[fake.widgets.length - 1], undefined);
});

test("read: empty text notifies without connecting", async () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  await controller.startRead("   ");
  assert.equal(fake.sessions.length, 0);
  assert.match(latestNotification(fake)?.message ?? "", /No assistant message/i);
});

test("read: escape cancels playback", async () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  const readPromise = controller.startRead("Long text to read.");
  await tick(20);

  controller.handleEscape();
  await readPromise;

  assert.equal(fake.players[0].stopped, true);
  assert.equal(fake.sessions[0].closed, true);
  assert.equal(controller.isActive, false);
  assert.match(latestNotification(fake)?.message ?? "", /Reading stopped/i);
});

test("read: player failure reports and does not connect", async () => {
  const fake = makeDeps();
  const controller = new VoiceController({
    ...fake.deps,
    async startPlayer() { throw new Error("no speaker"); },
  });
  await controller.startRead("hello");
  assert.match(latestNotification(fake)?.message ?? "", /no speaker/);
  assert.equal(fake.sessions.length, 0);
  assert.equal(controller.isActive, false);
});

// ------------------------------------------------------------------ talk mode

test("talk: duplex conversation summarizes and pastes", async () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  await controller.startTalk();

  assert.equal(fake.players.length, 1);
  assert.equal(fake.recorders.length, 1);
  assert.equal(fake.sessions.length, 1);
  assert.deepEqual(lastWidget(fake)?.[0], "💬 Voice conversation — talk away");

  const handlers = fake.sessions[0].handlers;
  handlers.onUserTranscriptDone?.("lets ship on friday");
  handlers.onAssistantTranscriptDelta?.("Sounds good, ");
  handlers.onAssistantTranscriptDone?.("Sounds good, I will prepare the release notes.");
  handlers.onAudioChunk?.(Buffer.from([7]));

  controller.handleEnter();
  await tick(30);

  assert.equal(fake.modelCalls.length, 1);
  assert.match(fake.modelCalls[0].userInput, /User: lets ship on friday/);
  assert.match(fake.modelCalls[0].userInput, /Assistant: Sounds good, I will prepare the release notes\./);
  assert.deepEqual(fake.pastes, ["CLEANED RESULT"]);
  assert.equal(fake.recorders[0].stopped, true);
  assert.equal(fake.players[0].stopped, true);
  assert.equal(fake.sessions[0].closed, true);
  assert.equal(controller.isActive, false);
});

test("talk: in-progress deltas are flushed into the transcript on stop", async () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  await controller.startTalk();

  const handlers = fake.sessions[0].handlers;
  handlers.onUserTranscriptDelta?.("half a thought about shipping");
  // No done event; Enter should still capture the delta.
  controller.handleEnter();
  await tick(30);

  assert.match(fake.modelCalls[0].userInput, /half a thought about shipping/);
});

test("talk: silence watchdog triggers summarization", async () => {
  const fake = makeDeps({ maxWaitSeconds: 0.1 });
  const controller = new VoiceController(fake.deps);
  await controller.startTalk();

  fake.sessions[0].handlers.onUserTranscriptDone?.("quick question about deploy");
  await tick(400);

  assert.equal(controller.isActive, false);
  assert.equal(fake.modelCalls.length, 1);
  assert.deepEqual(fake.pastes, ["CLEANED RESULT"]);
});

test("talk: nothing captured notifies without model call", async () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  await controller.startTalk();
  controller.handleEnter();
  await tick(30);

  assert.equal(fake.modelCalls.length, 0);
  assert.match(latestNotification(fake)?.message ?? "", /Nothing was captured/i);
});

test("talk: recorder failure stops player and reports", async () => {
  const fake = makeDeps();
  const controller = new VoiceController({
    ...fake.deps,
    async startRecorder() { throw new Error("mic broken"); },
  });
  await controller.startTalk();

  assert.match(latestNotification(fake)?.message ?? "", /mic broken/);
  assert.equal(fake.players[0].stopped, true);
  assert.equal(fake.sessions[0].closed, true);
  assert.equal(controller.isActive, false);
});

// ------------------------------------------------------------- misc lifecycle

test("handleEnter/handleEscape are no-ops when inactive", () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  controller.handleEnter();
  controller.handleEscape();
  assert.deepEqual(fake.pastes, []);
  assert.equal(fake.notifications.length, 0);
});

test("dispose closes an active session silently", async () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  controller.dispose();

  assert.equal(controller.isActive, false);
  assert.equal(fake.sessions[0].closed, true);
  assert.equal(fake.recorders[0].stopped, true);
  // dispose is silent: no notifications
  assert.equal(fake.notifications.length, 0);
});

test("guard: starting while another voice session is active is the caller's job", async () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  assert.equal(controller.isActive, true);
  assert.equal(controller.mode, "prompt");
  controller.handleEscape();
  assert.equal(controller.isActive, false);
  assert.equal(controller.mode, null);
});
// ------------------------------------------------- stop-and-flush on Enter

class CommittingSession extends FakeSession {
  commits = 0;
  commitInput(): void { this.commits += 1; }
}

function makeCommittingDeps(configOverrides: Partial<PiVoiceConfig> = {}): FakeDeps {
  const fake = makeDeps(configOverrides);
  fake.deps.connectSession = async (options) => {
    fake.connectOptions.push(options as Record<string, unknown>);
    const session = new CommittingSession(options.handlers);
    fake.sessions.push(session);
    return session;
  };
  return fake;
}

test("prompt: Enter right after speaking commits and waits for the transcript", async () => {
  const fake = makeCommittingDeps();
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  const session = fake.sessions[0] as CommittingSession;

  // 200 ms of audio, VAD has not committed yet.
  fake.recorders[0].onChunk(Buffer.alloc(9600));
  controller.handleEnter();
  await tick(10);

  assert.equal(fake.recorders[0].stopped, true);
  assert.equal(session.commits, 1);
  assert.equal(session.closed, false, "session stays open until the transcript arrives");
  assert.match(lastWidget(fake)?.[0] ?? "", /Transcribing/);

  session.handlers.onInputCommitted?.();
  session.handlers.onUserTranscriptDone?.("buy milk and eggs");
  await tick(120);

  assert.equal(session.closed, true);
  assert.match(fake.modelCalls[0]?.userInput ?? "", /buy milk and eggs/);
  assert.deepEqual(fake.pastes, ["CLEANED RESULT"]);
});

test("prompt: waits for a transcript already committed by server VAD, without re-committing", async () => {
  const fake = makeCommittingDeps();
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  const session = fake.sessions[0] as CommittingSession;

  fake.recorders[0].onChunk(Buffer.alloc(9600));
  session.handlers.onInputCommitted?.();
  fake.recorders[0].onChunk(Buffer.alloc(100)); // trailing sliver below 100 ms
  controller.handleEnter();
  await tick(10);
  assert.equal(session.commits, 0);
  assert.equal(session.closed, false);

  session.handlers.onUserTranscriptDone?.("hello world");
  await tick(120);
  assert.match(fake.modelCalls[0]?.userInput ?? "", /hello world/);
});

test("prompt: empty commit settles the flush and reports nothing caught", async () => {
  const fake = makeCommittingDeps();
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  const session = fake.sessions[0] as CommittingSession;

  fake.recorders[0].onChunk(Buffer.alloc(9600));
  controller.handleEnter();
  await tick(10);
  session.handlers.onEmptyCommit?.();
  await tick(120);

  assert.equal(session.closed, true);
  assert.equal(fake.modelCalls.length, 0);
  assert.match(latestNotification(fake)?.message ?? "", /didn't catch anything/);
});

test("prompt: Escape while transcribing cancels without pasting", async () => {
  const fake = makeCommittingDeps();
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  const session = fake.sessions[0] as CommittingSession;

  fake.recorders[0].onChunk(Buffer.alloc(9600));
  controller.handleEnter();
  await tick(10);
  controller.handleEscape();
  session.handlers.onUserTranscriptDone?.("too late");
  await tick(120);

  assert.equal(session.closed, true);
  assert.equal(controller.isActive, false);
  assert.equal(fake.modelCalls.length, 0);
  assert.deepEqual(fake.pastes, []);
});

test("talk: Enter commits the last user turn and ignores the unplayed reply", async () => {
  const fake = makeCommittingDeps();
  const controller = new VoiceController(fake.deps);
  await controller.startTalk();
  const session = fake.sessions[0] as CommittingSession;

  fake.recorders[0].onChunk(Buffer.alloc(9600));
  controller.handleEnter();
  await tick(10);
  assert.equal(session.commits, 1);
  assert.equal(fake.players[0].stopped, true);

  session.handlers.onInputCommitted?.();
  session.handlers.onAssistantTranscriptDone?.("reply nobody heard");
  session.handlers.onUserTranscriptDone?.("last thing I said");
  await tick(120);

  assert.match(fake.modelCalls[0]?.userInput ?? "", /last thing I said/);
  assert.doesNotMatch(fake.modelCalls[0]?.userInput ?? "", /reply nobody heard/);
});

// ------------------------------------------- no detail loss / ordering

test("prompt: segments keep speaking order and failed segments keep partial text", async () => {
  const fake = makeCommittingDeps();
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  const h = fake.sessions[0].handlers;

  h.onInputCommitted?.("item-1");
  h.onInputCommitted?.("item-2");
  h.onInputCommitted?.("item-3");
  h.onUserTranscriptDone?.("second part", "item-2"); // completes out of order
  h.onUserTranscriptDone?.("first part", "item-1");
  h.onUserTranscriptDelta?.("third part partial", "item-3");
  h.onUserTranscriptFailed?.("boom", "item-3");

  controller.handleEnter();
  await tick(150);
  assert.match(fake.modelCalls[0]?.userInput ?? "", /first part second part third part partial/);
});

test("prompt: dictation session never auto-starts model responses", async () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  assert.equal(fake.connectOptions[0].autoRespond, false);
  controller.handleEscape();
});

test("talk: user turn keeps its slot before the assistant reply even if transcribed late", async () => {
  const fake = makeCommittingDeps();
  const controller = new VoiceController(fake.deps);
  await controller.startTalk();
  const h = fake.sessions[0].handlers;

  h.onInputCommitted?.("u1");
  h.onAssistantTranscriptDone?.("Use Postgres.");
  h.onUserTranscriptDone?.("Which database should we use?", "u1");
  h.onInputCommitted?.("u2");
  h.onUserTranscriptDelta?.("Okay, Postgres it is", "u2");
  h.onUserTranscriptFailed?.("boom", "u2"); // never completes

  controller.handleEnter();
  await tick(150);
  const input = fake.modelCalls[0]?.userInput ?? "";
  assert.ok(input.indexOf("Which database") < input.indexOf("Use Postgres"), input);
  assert.match(input, /Okay, Postgres it is/);
});

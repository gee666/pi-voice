import { test } from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_CONFIG, type PiVoiceConfig } from "../extensions/config.ts";
import {
  formatSeconds,
  VoiceController,
  type PlayerLike,
  type RecorderLike,
  type SessionLike,
  type VoiceFlowDeps,
} from "../extensions/voice-flow.ts";
import type { RealtimeHandlers } from "../extensions/realtime.ts";

// ------------------------------------------------------------------ fakes

class FakeSession implements SessionLike {
  audioSent: Buffer[] = [];
  spokenTexts: string[] = [];
  commits = 0;
  closed = false;
  handlers: RealtimeHandlers;
  constructor(handlers: RealtimeHandlers) {
    this.handlers = handlers;
  }
  sendAudio(pcm: Buffer): void { if (!this.closed) this.audioSent.push(pcm); }
  sayText(text: string): void { this.spokenTexts.push(text); }
  commitInput(): void { this.commits += 1; }
  close(): void { this.closed = true; }
  isOpen(): boolean { return !this.closed; }
}

class FakeRecorder implements RecorderLike {
  stopped = false;
  drained = false;
  onChunk!: (pcm: Buffer) => void;
  /** Audio the fake "ffmpeg" still flushes when asked to stop gracefully. */
  tail: Buffer[] = [];
  stop(): void { this.stopped = true; }
  async drainAndStop(): Promise<void> {
    this.drained = true;
    for (const chunk of this.tail) this.onChunk(chunk);
    this.stop();
  }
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

/** A pi-ai AssistantMessage-shaped result (what registry.complete() really resolves). */
function assistantMessage(overrides: Record<string, unknown> = {}): unknown {
  return {
    role: "assistant",
    content: [{ type: "text", text: "CLEANED RESULT" }],
    api: "openai-codex-responses",
    provider: "openai-codex",
    model: "gpt-6-luna",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: Date.now(),
    ...overrides,
  };
}

/** A gate: an awaitable the test opens later, to pause a fake mid-start. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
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
  modelCalls: Array<{ systemPrompt: string; userInput: string; timestamp?: number; signal?: AbortSignal }>;
  connectOptions: Array<Record<string, unknown>>;
  setAuth(auth: { apiKey?: string; baseUrl?: string; headers?: Record<string, string | null> } | undefined): void;
  setModel(model: unknown): void;
  setResult(result: unknown | ((signal?: AbortSignal) => Promise<unknown>)): void;
  gates: { auth?: Promise<void>; connect?: Promise<void>; recorder?: Promise<void>; player?: Promise<void> };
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
  const gates: FakeDeps["gates"] = {};

  let authResult: { apiKey?: string; baseUrl?: string; headers?: Record<string, string | null> } | undefined = { apiKey: "test-token" };
  let modelResult: unknown = { id: "gpt-6-luna", provider: "openai-codex" };
  let completeResult: unknown | ((signal?: AbortSignal) => Promise<unknown>) = assistantMessage();

  const config: PiVoiceConfig = { ...DEFAULT_CONFIG, ...configOverrides };

  const deps: VoiceFlowDeps = {
    config,
    registry: {
      async getProviderAuth() {
        await gates.auth;
        return authResult === undefined ? undefined : { auth: authResult, source: "test" };
      },
      find() { return (modelResult ?? undefined) as never; },
      async complete(_model, context, options) {
        const userMessage = context.messages[0] as { content: Array<{ text?: string }>; timestamp?: number };
        modelCalls.push({
          systemPrompt: context.systemPrompt ?? "",
          userInput: userMessage.content[0]?.text ?? "",
          timestamp: userMessage.timestamp,
          signal: options?.signal,
        });
        const result = typeof completeResult === "function"
          ? await (completeResult as (signal?: AbortSignal) => Promise<unknown>)(options?.signal)
          : completeResult;
        return result as never;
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
      await gates.connect;
      return session;
    },
    async startRecorder(options) {
      const recorder = new FakeRecorder();
      recorder.onChunk = options.onChunk;
      recorders.push(recorder);
      await gates.recorder;
      return recorder;
    },
    async startPlayer() {
      const player = new FakePlayer();
      players.push(player);
      await gates.player;
      return player;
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
    gates,
    setAuth(auth) { authResult = auth; },
    setModel(model) { modelResult = model; },
    setResult(result) { completeResult = result; },
  };
}

function latestNotification(fake: FakeDeps): { message: string; level?: string } | undefined {
  return fake.notifications[fake.notifications.length - 1];
}

function lastWidget(fake: FakeDeps): string[] | undefined {
  return fake.widgets[fake.widgets.length - 1];
}

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Count live intervals created by the controller (to prove none linger). */
function trackIntervals(): { live(): number; restore(): void } {
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  const live = new Set<unknown>();
  globalThis.setInterval = ((fn: () => void, ms?: number) => {
    const handle = realSet(fn, ms);
    live.add(handle);
    return handle;
  }) as typeof setInterval;
  globalThis.clearInterval = ((handle?: Parameters<typeof clearInterval>[0]) => {
    live.delete(handle);
    realClear(handle);
  }) as typeof clearInterval;
  return {
    live: () => live.size,
    restore: () => {
      globalThis.setInterval = realSet;
      globalThis.clearInterval = realClear;
    },
  };
}

// ---------------------------------------------------------------- prompt mode

test("prompt: dictation flows to formatting model and result is pasted", async () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);

  await controller.startPrompt();
  assert.equal(controller.isActive, true);
  assert.equal(fake.sessions.length, 1);
  assert.deepEqual(fake.connectOptions[0].outputModalities, ["text"]);
  assert.equal(lastWidget(fake)?.[0], "🎙️ Listening — speak now");
  assert.match(lastWidget(fake)?.[1] ?? "", /Press Enter/);
  assert.match(lastWidget(fake)?.[1] ?? "", /30s of silence/);

  fake.recorders[0].onChunk(Buffer.from([1, 2, 3]));
  assert.equal(fake.sessions[0].audioSent.length, 1);

  const handlers = fake.sessions[0].handlers;
  handlers.onSpeechStarted?.();
  handlers.onUserTranscriptDelta?.("um buy milk and ");
  handlers.onUserTranscriptDelta?.("eggs please");

  controller.handleEnter();
  await tick(30);

  assert.equal(fake.modelCalls.length, 1);
  assert.match(fake.modelCalls[0].userInput, /buy milk and eggs please/);
  assert.match(fake.modelCalls[0].systemPrompt, /paragraph/i);
  assert.equal(typeof fake.modelCalls[0].timestamp, "number", "user message carries a timestamp");
  assert.ok(fake.modelCalls[0].signal instanceof AbortSignal, "complete() gets an abort signal");
  assert.deepEqual(fake.pastes, ["CLEANED RESULT"]);
  assert.equal(controller.isActive, false);
  assert.equal(lastWidget(fake), undefined);
  assert.equal(fake.statuses[fake.statuses.length - 1], undefined);
  assert.equal(fake.recorders[0].drained, true, "mic is drained gracefully");
  assert.equal(fake.sessions[0].closed, true);
});

test("prompt: auth headers and token are forwarded to the session", async () => {
  const fake = makeDeps();
  fake.setAuth({ apiKey: "tok", headers: { "x-extra": "1", "x-removed": null } });
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  assert.equal(fake.connectOptions[0].token, "tok");
  assert.deepEqual(fake.connectOptions[0].headers, { "x-extra": "1" });
  assert.match(String(fake.connectOptions[0].url), /^wss:\/\/api\.openai\.com\/v1\/realtime\?model=/);
  controller.handleEscape();
});

test("prompt: a custom provider connects to its own baseUrl", async () => {
  const fake = makeDeps({ provider: "my-proxy" });
  fake.setAuth({ apiKey: "proxy-key", baseUrl: "https://proxy.example.com/v1" });
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  assert.match(String(fake.connectOptions[0].url), /^wss:\/\/proxy\.example\.com\/v1\/realtime\?model=/);
  controller.handleEscape();
});

test("prompt: a custom provider without baseUrl or realtime-url never connects to OpenAI", async () => {
  const fake = makeDeps({ provider: "my-proxy" });
  fake.setAuth({ apiKey: "proxy-key" });
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  assert.equal(fake.connectOptions.length, 0);
  assert.equal(controller.isActive, false);
  assert.match(latestNotification(fake)?.message ?? "", /realtime-url/);
});

test("prompt: trailing audio flushed by the mic on stop reaches the session before the commit", async () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  const session = fake.sessions[0];
  fake.recorders[0].tail = [Buffer.alloc(9600)];

  controller.handleEnter();
  await tick(10);
  assert.equal(session.audioSent.length, 1, "drained tail was sent");
  assert.equal(session.commits, 1, "and committed (>= 100 ms)");
  session.handlers.onInputCommitted?.("i1");
  session.handlers.onUserTranscriptDone?.("last word", "i1");
  await tick(120);
  assert.match(fake.modelCalls[0]?.userInput ?? "", /last word/);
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

  fake.sessions[0].handlers.onUserTranscriptDelta?.("hello");
  await tick(400);

  assert.equal(controller.isActive, false);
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

test("prompt: missing formatting model falls back to raw transcript", async () => {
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

test("prompt: stopReason error falls back to raw transcript and shows the real error", async () => {
  const fake = makeDeps();
  fake.setResult(assistantMessage({ content: [], stopReason: "error", errorMessage: "429 rate limited" }));
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  fake.sessions[0].handlers.onUserTranscriptDone?.("some dictation");
  controller.handleEnter();
  await tick(30);

  assert.deepEqual(fake.pastes, ["some dictation"]);
  assert.match(latestNotification(fake)?.message ?? "", /429 rate limited/);
  assert.equal(latestNotification(fake)?.level, "warning");
});

test("prompt: partial output with stopReason error is not pasted", async () => {
  const fake = makeDeps();
  fake.setResult(assistantMessage({ content: [{ type: "text", text: "Hel" }], stopReason: "error", errorMessage: "stream reset" }));
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  fake.sessions[0].handlers.onUserTranscriptDone?.("hello world this is long");
  controller.handleEnter();
  await tick(30);

  assert.deepEqual(fake.pastes, ["hello world this is long"]);
  assert.match(latestNotification(fake)?.message ?? "", /stream reset/);
});

test("prompt: truncated output (stopReason length) falls back to raw transcript", async () => {
  const fake = makeDeps();
  fake.setResult(assistantMessage({ content: [{ type: "text", text: "half of it" }], stopReason: "length" }));
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  fake.sessions[0].handlers.onUserTranscriptDone?.("the full dictation");
  controller.handleEnter();
  await tick(30);

  assert.deepEqual(fake.pastes, ["the full dictation"]);
  assert.match(latestNotification(fake)?.message ?? "", /length/);
});

test("prompt: empty model output falls back to raw transcript", async () => {
  const fake = makeDeps();
  fake.setResult(assistantMessage({ content: [{ type: "thinking", thinking: "hmm" }] }));
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  fake.sessions[0].handlers.onUserTranscriptDone?.("words");
  controller.handleEnter();
  await tick(30);
  assert.deepEqual(fake.pastes, ["words"]);
  assert.match(latestNotification(fake)?.message ?? "", /empty result/);
});

test("prompt: a throwing registry still falls back to raw transcript", async () => {
  const fake = makeDeps();
  fake.setResult(async () => { throw new Error("model down"); });
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  fake.sessions[0].handlers.onUserTranscriptDone?.("some dictation");
  controller.handleEnter();
  await tick(30);

  assert.deepEqual(fake.pastes, ["some dictation"]);
  assert.match(latestNotification(fake)?.message ?? "", /model down/);
});

test("prompt: stays busy with a formatting widget; Escape aborts it and nothing is pasted", async () => {
  const fake = makeDeps();
  let sawSignal: AbortSignal | undefined;
  const release = gate();
  fake.setResult(async (signal?: AbortSignal) => {
    sawSignal = signal;
    await release.wait;
    return assistantMessage(signal?.aborted ? { content: [], stopReason: "aborted" } : {});
  });
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  fake.sessions[0].handlers.onUserTranscriptDone?.("format me");
  controller.handleEnter();
  await tick(20);

  assert.equal(controller.isActive, true, "still busy while formatting");
  assert.match(lastWidget(fake)?.[0] ?? "", /Formatting/);
  controller.handleEscape();
  assert.equal(sawSignal?.aborted, true);
  release.open();
  await tick(20);

  assert.deepEqual(fake.pastes, []);
  assert.equal(controller.isActive, false);
  assert.match(latestNotification(fake)?.message ?? "", /nothing was pasted/);
});

test("prompt: a second start while formatting is ignored", async () => {
  const fake = makeDeps();
  const release = gate();
  fake.setResult(async () => { await release.wait; return assistantMessage(); });
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  fake.sessions[0].handlers.onUserTranscriptDone?.("first");
  controller.handleEnter();
  await tick(20);
  await controller.startPrompt();
  assert.equal(fake.sessions.length, 1, "no second session while busy");
  release.open();
  await tick(20);
  assert.deepEqual(fake.pastes, ["CLEANED RESULT"]);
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

test("prompt: connection closing while listening finalizes with what was captured", async () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  const session = fake.sessions[0];
  session.handlers.onUserTranscriptDone?.("captured before the drop");
  session.closed = true;
  session.handlers.onClosed?.(1006, "network");
  await tick(30);

  assert.ok(fake.notifications.some((n) => /Voice connection closed \(1006: network\)/.test(n.message)));
  assert.equal(fake.recorders[0].stopped, true);
  assert.deepEqual(fake.pastes, ["CLEANED RESULT"]);
  assert.match(fake.modelCalls[0].userInput, /captured before the drop/);
  assert.equal(controller.isActive, false);
});

test("prompt: connection closing while starting cancels cleanly", async () => {
  const fake = makeDeps();
  const recorderGate = gate();
  fake.gates.recorder = recorderGate.wait;
  const controller = new VoiceController(fake.deps);
  const starting = controller.startPrompt();
  await tick(5);
  fake.sessions[0].handlers.onClosed?.(1011, "");
  recorderGate.open();
  await starting;

  assert.equal(controller.isActive, false);
  assert.equal(fake.recorders[0].stopped, true);
  assert.equal(fake.sessions[0].closed, true);
  assert.match(latestNotification(fake)?.message ?? "", /closed \(1011\) while starting/);
});

// ------------------------------------- cancel while starting (regressions)

for (const point of ["auth", "connect", "recorder"] as const) {
  for (const how of ["Escape", "Enter", "/voice:stop", "dispose"] as const) {
    test(`prompt: ${how} while waiting for ${point} leaves nothing running`, async () => {
      const intervals = trackIntervals();
      try {
        const fake = makeDeps();
        const g = gate();
        fake.gates[point] = g.wait;
        const controller = new VoiceController(fake.deps);
        const starting = controller.startPrompt();
        await tick(5);
        assert.equal(controller.isActive, true);

        if (how === "Escape") controller.handleEscape();
        else if (how === "Enter") controller.handleEnter();
        else if (how === "/voice:stop") controller.stop();
        else controller.dispose();
        if (how === "Enter") {
          // Enter is ignored until listening starts; cancel through Escape instead.
          assert.equal(controller.isActive, true);
          controller.handleEscape();
        }
        assert.equal(controller.isActive, false);
        g.open();
        await starting;
        await tick(5);

        for (const session of fake.sessions) assert.equal(session.closed, true, "session closed");
        for (const recorder of fake.recorders) assert.equal(recorder.stopped, true, "recorder stopped");
        assert.equal(intervals.live(), 0, "no lingering watchdog interval");
        assert.equal(controller.isActive, false);
        assert.notEqual(lastWidget(fake)?.[0], "🎙️ Listening — speak now", "no stale listening widget");
        assert.deepEqual(fake.pastes, []);
      } finally {
        intervals.restore();
      }
    });
  }
}

test("prompt: after cancelling during connect a new dictation can start", async () => {
  const fake = makeDeps();
  const g = gate();
  fake.gates.connect = g.wait;
  const controller = new VoiceController(fake.deps);
  const first = controller.startPrompt();
  await tick(5);
  controller.handleEscape();
  fake.gates.connect = undefined;
  await controller.startPrompt();
  assert.equal(controller.isActive, true);
  g.open();
  await first;
  assert.equal(fake.sessions[0].closed, true, "first session closed");
  assert.equal(fake.sessions[1].closed, false, "second session unaffected");
  assert.equal(controller.isActive, true, "second run still owns the controller");
  controller.handleEscape();
});

test("dispose during formatting aborts the model call and never pastes", async () => {
  const fake = makeDeps();
  const release = gate();
  let sawSignal: AbortSignal | undefined;
  fake.setResult(async (signal?: AbortSignal) => { sawSignal = signal; await release.wait; return assistantMessage(); });
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  fake.sessions[0].handlers.onUserTranscriptDone?.("text");
  controller.handleEnter();
  await tick(20);
  controller.dispose();
  assert.equal(sawSignal?.aborted, true);
  release.open();
  await tick(20);
  assert.deepEqual(fake.pastes, []);
  await controller.startPrompt();
  assert.equal(fake.sessions.length, 1, "a disposed controller does not start again");
});

test("UI that throws (stale ctx) does not break finalize", async () => {
  const fake = makeDeps();
  let broken = false;
  const ui = fake.deps.ui;
  const controller = new VoiceController({
    ...fake.deps,
    ui: {
      notify: (m, l) => { if (broken) throw new Error("stale"); ui.notify(m, l); },
      setWidget: (w) => { if (broken) throw new Error("stale"); ui.setWidget(w); },
      setStatus: (s) => { if (broken) throw new Error("stale"); ui.setStatus(s); },
      paste: () => { throw new Error("stale ctx"); },
    },
  });
  await controller.startPrompt();
  fake.sessions[0].handlers.onUserTranscriptDone?.("text");
  broken = true;
  controller.handleEnter();
  await tick(30);
  assert.equal(controller.isActive, false);
});

// ------------------------------------------------- stop-and-flush on Enter

test("prompt: Enter right after speaking commits and waits for the transcript", async () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  const session = fake.sessions[0];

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
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  const session = fake.sessions[0];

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
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  const session = fake.sessions[0];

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
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  const session = fake.sessions[0];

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

test("prompt: segments keep speaking order and failed segments keep partial text", async () => {
  const fake = makeDeps();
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

test("prompt: /voice:stop finishes like Enter", async () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  fake.sessions[0].handlers.onUserTranscriptDone?.("stop me");
  assert.equal(controller.stop(), true);
  await tick(30);
  assert.deepEqual(fake.pastes, ["CLEANED RESULT"]);
  assert.equal(controller.stop(), false, "nothing active any more");
});

test("prompt: wantsEnter is true for dictation only", async () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  assert.equal(controller.wantsEnter, false);
  await controller.startPrompt();
  assert.equal(controller.wantsEnter, true);
  controller.handleEscape();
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
  assert.match(lastWidget(fake)?.[0] ?? "", /Reading aloud — press Escape/);
  assert.equal(controller.wantsEnter, false, "Enter is not intercepted while reading");

  const handlers = fake.sessions[0].handlers;
  handlers.onAudioChunk?.(Buffer.from([9, 9]));
  handlers.onResponseDone?.("completed");

  await readPromise;
  assert.deepEqual(fake.players[0].written, [Buffer.from([9, 9])]);
  assert.equal(fake.players[0].ended, true);
  assert.equal(controller.isActive, false);
  assert.equal(lastWidget(fake), undefined);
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

test("read: /voice:stop stops playback", async () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  const readPromise = controller.startRead("Long text to read.");
  await tick(20);
  assert.equal(controller.stop(), true);
  await readPromise;
  assert.equal(fake.players[0].stopped, true);
  assert.equal(controller.isActive, false);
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

test("read: a server error settles immediately instead of waiting for the timeout", async () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  const readPromise = controller.startRead("hello");
  await tick(20);
  fake.sessions[0].handlers.onError?.("Invalid voice");
  await readPromise;
  assert.equal(controller.isActive, false);
  assert.equal(fake.players[0].stopped, true);
  assert.match(latestNotification(fake)?.message ?? "", /Reading failed: Invalid voice/);
});

test("read: connection closing settles immediately", async () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  const readPromise = controller.startRead("hello");
  await tick(20);
  fake.sessions[0].handlers.onClosed?.(1006, "");
  await readPromise;
  assert.equal(controller.isActive, false);
  assert.match(latestNotification(fake)?.message ?? "", /Reading failed: the voice connection closed \(1006\)/);
});

test("read: a failed response is reported", async () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  const readPromise = controller.startRead("hello");
  await tick(20);
  fake.sessions[0].handlers.onResponseDone?.("failed", "quota exceeded");
  await readPromise;
  assert.match(latestNotification(fake)?.message ?? "", /quota exceeded/);
});

for (const point of ["player", "auth", "connect"] as const) {
  test(`read: Escape while waiting for ${point} leaves nothing running`, async () => {
    const fake = makeDeps();
    const g = gate();
    fake.gates[point] = g.wait;
    const controller = new VoiceController(fake.deps);
    const reading = controller.startRead("hello");
    await tick(5);
    controller.handleEscape();
    g.open();
    await reading;
    await tick(5);

    for (const player of fake.players) assert.equal(player.stopped, true, "player stopped");
    for (const session of fake.sessions) assert.equal(session.closed, true, "session closed");
    for (const session of fake.sessions) assert.deepEqual(session.spokenTexts, [], "nothing was spoken");
    assert.equal(controller.isActive, false);
    assert.doesNotMatch(lastWidget(fake)?.[0] ?? "", /Reading aloud/, "no stale reading widget");
  });
}

// ------------------------------------------------------------- misc lifecycle

test("handleEnter/handleEscape/stop are no-ops when inactive", () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  controller.handleEnter();
  controller.handleEscape();
  assert.equal(controller.stop(), false);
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
  assert.equal(fake.notifications.length, 0);
});

test("a second start while active is ignored", async () => {
  const fake = makeDeps();
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  assert.equal(controller.mode, "prompt");
  await controller.startRead("hello");
  assert.equal(controller.mode, "prompt");
  assert.equal(fake.players.length, 0);
  controller.handleEscape();
  assert.equal(controller.isActive, false);
  assert.equal(controller.mode, null);
});

test("formatSeconds shows whole minutes only when exact", () => {
  assert.equal(formatSeconds(30), "30s");
  assert.equal(formatSeconds(60), "1 min");
  assert.equal(formatSeconds(90), "90s");
  assert.equal(formatSeconds(120), "2 min");
  assert.equal(formatSeconds(0.1), "0.1s");
});

test("prompt: watchdog never auto-stops while the user is still speaking", async () => {
  const fake = makeDeps({ maxWaitSeconds: 0.1 });
  const controller = new VoiceController(fake.deps);
  await controller.startPrompt();
  const h = fake.sessions[0].handlers;
  h.onSpeechStarted?.();
  await tick(500); // long monologue, no VAD events
  assert.equal(controller.isActive, true);
  assert.equal(fake.recorders[0].stopped, false);
  h.onSpeechStopped?.();
  await tick(500);
  assert.equal(fake.recorders[0].stopped, true);
});

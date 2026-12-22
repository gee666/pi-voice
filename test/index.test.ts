import { test } from "node:test";
import assert from "node:assert/strict";

import index, { classifyVoiceKey } from "../extensions/index.ts";

type Handler = (...args: unknown[]) => unknown;

interface FakePi {
  commands: Map<string, { description?: string; handler: Handler }>;
  events: Map<string, Handler>;
}

function fakePi(): FakePi {
  const commands = new Map<string, { description?: string; handler: Handler }>();
  const events = new Map<string, Handler>();
  return {
    commands,
    events,
    registerCommand: (name: string, def: { description?: string; handler: Handler }) => {
      commands.set(name, def);
    },
    on: (event: string, handler: Handler) => {
      events.set(event, handler);
    },
  } as unknown as FakePi;
}

function fakeCtx(mode: "tui" | "rpc" = "tui") {
  const notifications: string[] = [];
  const pasted: string[] = [];
  let inputHandler: ((data: string) => unknown) | undefined;
  let stale = false;
  const ui = {
    notify: (message: string) => notifications.push(message),
    setWidget: () => {},
    setStatus: () => {},
    pasteToEditor: (text: string) => pasted.push(text),
    onTerminalInput: (handler: (data: string) => unknown) => {
      inputHandler = handler;
      return () => { inputHandler = undefined; };
    },
  };
  const ctx = {
    mode,
    hasUI: true,
    cwd: "/nonexistent-pi-voice-test",
    isProjectTrusted: () => false,
    modelRegistry: { getProviderAuth: async () => undefined, find: () => undefined, complete: async () => ({}) },
    sessionManager: { getBranch: () => [] },
    get ui() {
      if (stale) throw new Error("This extension ctx is stale");
      return ui;
    },
  };
  return {
    ctx,
    notifications,
    pasted,
    input: (data: string) => inputHandler?.(data),
    hasInputHandler: () => inputHandler !== undefined,
    makeStale: () => { stale = true; },
  };
}

test("extension registers prompt, read, and stop commands (no talk)", () => {
  const pi = fakePi();
  index(pi as never);
  assert.deepEqual([...pi.commands.keys()].sort(), ["voice:prompt", "voice:read", "voice:stop"]);
  for (const def of pi.commands.values()) {
    assert.ok(def.description && def.description.length > 0, "every command has a description");
  }
});

test("extension subscribes to session lifecycle events", () => {
  const pi = fakePi();
  index(pi as never);
  assert.ok(pi.events.has("session_start"));
  assert.ok(pi.events.has("session_shutdown"));
});

test("voice resolves credentials on demand, not when a Pi session starts", async () => {
  const pi = fakePi();
  index(pi as never);
  const f = fakeCtx();
  let authCalls = 0;
  f.ctx.modelRegistry.getProviderAuth = async () => { authCalls++; return undefined; };

  await pi.events.get("session_start")!({ type: "session_start", reason: "startup" }, f.ctx);
  assert.equal(authCalls, 0);
  await pi.commands.get("voice:prompt")!.handler("", f.ctx);
  assert.equal(authCalls, 1);
  assert.ok(f.notifications.some((n) => /Voice provider not found/.test(n)));
  await pi.events.get("session_shutdown")!({ type: "session_shutdown", reason: "quit" }, f.ctx);
});

test("classifyVoiceKey understands legacy and kitty-protocol Enter/Escape", () => {
  assert.equal(classifyVoiceKey("\r"), "enter");
  assert.equal(classifyVoiceKey("\x1b"), "escape");
  assert.equal(classifyVoiceKey("\x1b[27u"), "escape");
  assert.equal(classifyVoiceKey("\x1b[13u"), "enter");
  assert.equal(classifyVoiceKey("\x1b[27;1:3u"), undefined, "key releases are ignored");
  assert.equal(classifyVoiceKey("a"), undefined);
});

test("/voice:stop with nothing active says so", async () => {
  const pi = fakePi();
  index(pi as never);
  const f = fakeCtx();
  await pi.events.get("session_start")!({ type: "session_start", reason: "startup" }, f.ctx);
  await pi.commands.get("voice:stop")!.handler("", f.ctx);
  assert.ok(f.notifications.some((n) => /not active/.test(n)));
  await pi.events.get("session_shutdown")!({ type: "session_shutdown", reason: "quit" }, f.ctx);
});

test("terminal input is ignored while voice is idle and unsubscribed on shutdown", async () => {
  const pi = fakePi();
  index(pi as never);
  const f = fakeCtx();
  await pi.events.get("session_start")!({ type: "session_start", reason: "startup" }, f.ctx);
  assert.equal(f.hasInputHandler(), true);
  assert.equal(f.input("\r"), undefined);
  assert.equal(f.input("\x1b"), undefined);
  await pi.events.get("session_shutdown")!({ type: "session_shutdown", reason: "quit" }, f.ctx);
  assert.equal(f.hasInputHandler(), false);
});

test("non-TUI modes do not register terminal input", async () => {
  const pi = fakePi();
  index(pi as never);
  const f = fakeCtx("rpc");
  await pi.events.get("session_start")!({ type: "session_start", reason: "startup" }, f.ctx);
  assert.equal(f.hasInputHandler(), false);
  await pi.events.get("session_shutdown")!({ type: "session_shutdown", reason: "quit" }, f.ctx);
});

test("a stale ctx after shutdown is never touched by late work", async () => {
  const pi = fakePi();
  index(pi as never);
  const f = fakeCtx();
  await pi.events.get("session_start")!({ type: "session_start", reason: "startup" }, f.ctx);
  await pi.events.get("session_shutdown")!({ type: "session_shutdown", reason: "new" }, f.ctx);
  f.makeStale();
  // Commands after shutdown are ignored instead of throwing on the stale ctx.
  await pi.commands.get("voice:stop")!.handler("", f.ctx);
  await pi.commands.get("voice:read")!.handler("", f.ctx);
  await new Promise((resolve) => setTimeout(resolve, 10));
});

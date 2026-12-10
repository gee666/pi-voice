import { test } from "node:test";
import assert from "node:assert/strict";

import index from "../extensions/index.ts";

interface FakePi {
  commands: Map<string, { description?: string }>;
  events: Map<string, unknown>;
}

function fakePi(): FakePi {
  const commands = new Map<string, { description?: string }>();
  const events = new Map<string, unknown>();
  return {
    commands,
    events,
    // Minimal ExtensionAPI surface used at load time.
    registerCommand: (name: string, def: { description?: string }) => {
      commands.set(name, def);
    },
    on: (event: string, handler: unknown) => {
      events.set(event, handler);
    },
  } as unknown as FakePi;
}

test("extension registers the three voice commands", () => {
  const pi = fakePi();
  index(pi as never);
  assert.deepEqual([...pi.commands.keys()].sort(), ["voice:prompt", "voice:read", "voice:talk"]);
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
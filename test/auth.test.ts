import { test } from "node:test";
import assert from "node:assert/strict";

import { deriveRealtimeUrl, providerHasVoiceAuth, resolveVoiceAuth } from "../extensions/auth.ts";

function fakeRegistry(auth: Record<string, { apiKey?: string; baseUrl?: string; headers?: Record<string, string | null> } | undefined>) {
  return {
    async getProviderAuth(provider: string) {
      const a = auth[provider];
      return a === undefined ? undefined : { auth: a, source: "test" };
    },
  };
}

test("resolveVoiceAuth returns the token for a configured provider", async () => {
  const registry = fakeRegistry({ "openai-codex": { apiKey: "tok-123", baseUrl: "https://chatgpt.com/backend-api" } });
  const result = await resolveVoiceAuth(registry, "openai-codex");
  assert.equal(result.ok, true);
  assert.equal(result.token, "tok-123");
  assert.equal(result.baseUrl, "https://chatgpt.com/backend-api");
});

test("resolveVoiceAuth reports missing provider clearly", async () => {
  const registry = fakeRegistry({});
  const result = await resolveVoiceAuth(registry, "openai-dmitry");
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /Voice provider not found/);
  assert.match(result.error ?? "", /openai-dmitry/);
});

test("resolveVoiceAuth rejects empty tokens", async () => {
  const registry = fakeRegistry({ openai: { apiKey: "  " } });
  const result = await resolveVoiceAuth(registry, "openai");
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /Voice provider not found/);
});

test("resolveVoiceAuth turns registry errors into messages", async () => {
  const registry = {
    async getProviderAuth() {
      throw new Error("registry exploded");
    },
  };
  const result = await resolveVoiceAuth(registry, "openai-codex");
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /registry exploded/);
});

test("providerHasVoiceAuth mirrors resolveVoiceAuth", async () => {
  const ok = await providerHasVoiceAuth(fakeRegistry({ openai: { apiKey: "x" } }), "openai");
  assert.equal(ok, true);
  const missing = await providerHasVoiceAuth(fakeRegistry({}), "openai");
  assert.equal(missing, false);
});

test("deriveRealtimeUrl for known OpenAI providers", () => {
  for (const provider of ["openai", "openai-codex"]) {
    const url = deriveRealtimeUrl(provider, {}, {}, "gpt-realtime-2");
    assert.equal(url, "wss://api.openai.com/v1/realtime?model=gpt-realtime-2");
  }
});

test("deriveRealtimeUrl derives from custom provider baseUrl", () => {
  const url = deriveRealtimeUrl(
    "openai-dmitry",
    { baseUrl: "https://proxy.example.com/v1" },
    {},
    "voice-x",
  );
  assert.equal(url, "wss://proxy.example.com/v1/realtime?model=voice-x");
});

test("deriveRealtimeUrl appends /v1 when baseUrl lacks it", () => {
  const url = deriveRealtimeUrl("custom", { baseUrl: "https://proxy.example.com" }, {}, "voice-x");
  assert.equal(url, "wss://proxy.example.com/v1/realtime?model=voice-x");
});

test("deriveRealtimeUrl does not double-append paths", () => {
  const url = deriveRealtimeUrl("custom", { baseUrl: "https://proxy.example.com/v1/realtime" }, {}, "voice-x");
  assert.equal(url, "wss://proxy.example.com/v1/realtime?model=voice-x");
});

test("deriveRealtimeUrl converts http to ws", () => {
  const url = deriveRealtimeUrl("custom", { baseUrl: "http://localhost:8080/v1" }, {}, "voice-x");
  assert.equal(url, "ws://localhost:8080/v1/realtime?model=voice-x");
});

test("deriveRealtimeUrl keeps an existing model query param", () => {
  const url = deriveRealtimeUrl("openai", {}, { realtimeUrl: "wss://api.openai.com/v1/realtime?model=other" }, "gpt-realtime-2");
  assert.equal(url, "wss://api.openai.com/v1/realtime?model=other");
});

test("deriveRealtimeUrl prefers the realtime-url override", () => {
  const url = deriveRealtimeUrl("openai-codex", { baseUrl: "https://chatgpt.com/backend-api" }, { realtimeUrl: "wss://voice.example.com/live" }, "voice-x");
  assert.equal(url, "wss://voice.example.com/live?model=voice-x");
});

test("deriveRealtimeUrl refuses (never falls back to OpenAI) when a custom baseUrl is invalid", () => {
  assert.equal(deriveRealtimeUrl("custom", { baseUrl: "not a url" }, {}, "voice-x"), undefined);
  assert.equal(deriveRealtimeUrl("custom", { baseUrl: "file:///etc/passwd" }, {}, "voice-x"), undefined);
});

test("deriveRealtimeUrl refuses a custom provider without baseUrl or realtime-url", () => {
  assert.equal(deriveRealtimeUrl("custom", {}, {}, "voice-x"), undefined);
  assert.equal(
    deriveRealtimeUrl("custom", {}, { realtimeUrl: "wss://voice.example.com/v1/realtime" }, "voice-x"),
    "wss://voice.example.com/v1/realtime?model=voice-x",
  );
});

test("resolveVoiceAuth forwards headers and drops null (removed) ones", async () => {
  const registry = fakeRegistry({ custom: { apiKey: "k", headers: { "x-a": "1", "x-b": null } } });
  const result = await resolveVoiceAuth(registry, "custom");
  assert.deepEqual(result.headers, { "x-a": "1" });
});
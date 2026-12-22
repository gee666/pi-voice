import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import voice from "../extensions/index.ts";
import { voiceFixture } from "./fixtures/voice.mjs";

const raw = "um update parse.ts keep exit code 17 and exclude legacy.json test empty input too";
const cleaned = "Update `parse.ts`, keep exit code 17, and exclude `legacy.json`. Test empty input, too.";

for (const mode of ["tui", "rpc"]) {
  test(`${mode}: finish keeps late speech and returns an editable dictation without submitting it`, async (t) => {
    const uiEvents = new EventEmitter();
    let captureStarted = false;
    const fixture = await voiceFixture(t, ({ type }, send) => {
      const transcription = "conversation.item.input_audio_transcription";
      if (type === "input_audio_buffer.append" && !captureStarted) {
        captureStarted = true;
        for (const item_id of ["first", "second"]) send({ type: "input_audio_buffer.committed", item_id });
        send({ type: `${transcription}.completed`, item_id: "second", transcript: "and exclude legacy.json" });
        send({ type: `${transcription}.delta`, item_id: "first", delta: "um update parse.ts keep exit code 17" });
        send({ type: `${transcription}.failed`, item_id: "first", error: { message: "fixture failure" } });
        uiEvents.emit("capture");
      } else if (type === "input_audio_buffer.commit") {
        send({ type: "input_audio_buffer.committed", item_id: "tail" });
        send({ type: `${transcription}.completed`, item_id: "tail", transcript: "test empty input too" });
      }
    });
    for (const [key, value] of Object.entries({ ...fixture.env, PI_CODING_AGENT_DIR: fixture.dir })) {
      const original = process.env[key];
      process.env[key] = value;
      t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
    }
    await writeFile(join(fixture.dir, "pi-voice.json"), JSON.stringify({ provider: "fixture", "summary-model": "cleanup" }));

    const commands = new Map();
    const hooks = new Map();
    const model = { provider: "fixture", id: "cleanup" };
    const complete = t.mock.fn(async () => mode === "tui"
      ? { stopReason: "stop", content: [{ type: "text", text: cleaned }] }
      : { stopReason: "length", content: [{ type: "text", text: "Incomplete rewrite." }] });
    let terminalInput;
    let draft = "Draft: ";
    const ctx = {
      cwd: fixture.dir,
      mode,
      isProjectTrusted: () => false,
      modelRegistry: {
        getProviderAuth: async (provider) => provider === "fixture" ? {
          auth: { apiKey: "fake-voice-key", baseUrl: fixture.baseUrl, headers: { "X-Voice-Test": "fixture" } },
        } : undefined,
        find: (provider, id) => provider === model.provider && id === model.id ? model : undefined,
        complete,
      },
      ui: {
        notify(message) { if (message.startsWith("pi-voice dictation:")) uiEvents.emit("dictation", message); },
        setWidget() {},
        setStatus() {},
        onTerminalInput(handler) { terminalInput = handler; return () => { terminalInput = undefined; }; },
        pasteToEditor(text) { draft += text; uiEvents.emit("dictation", text); },
      },
    };
    const submit = t.mock.fn();
    voice({ registerCommand: (name, command) => commands.set(name, command), on: (name, hook) => hooks.set(name, hook), sendUserMessage: submit });
    await hooks.get("session_start")({}, ctx);
    try {
      await commands.get("voice:prompt").handler("", ctx);
      if (!captureStarted) await once(uiEvents, "capture", { signal: AbortSignal.timeout(5000) });
      assert.equal(complete.mock.callCount(), 0, "dictation waits for the user to finish");
      const presented = once(uiEvents, "dictation", { signal: AbortSignal.timeout(5000) });
      const keyResult = mode === "tui" ? terminalInput?.("\x1b[13u") : undefined;
      if (mode === "rpc") await commands.get("voice:stop").handler("", ctx);

      assert.deepEqual(await presented, [mode === "tui" ? cleaned : `pi-voice dictation:\n${raw}`]);
      if (mode === "tui") assert.deepEqual(keyResult, { consume: true });
      assert.equal(draft, mode === "tui" ? `Draft: ${cleaned}` : "Draft: ");
      assert.equal(submit.mock.callCount(), 0);
      assert.equal(complete.mock.callCount(), 1);
      const [usedModel, request] = complete.mock.calls[0].arguments;
      assert.equal(usedModel, model);
      assert.match(request.systemPrompt, /Do NOT summarize/);
      assert.ok(request.messages[0].content[0].text.includes(`<transcript>\n${raw}\n</transcript>`));

      assert.equal(fixture.connections.length, 1);
      const { url, headers, messages } = fixture.connections[0];
      assert.equal(url, "/v1/realtime?model=gpt-realtime-2");
      assert.equal(headers.authorization, "Bearer fake-voice-key");
      assert.equal(headers["x-voice-test"], "fixture");
      assert.deepEqual(messages.map(({ type }) => type), ["session.update", "input_audio_buffer.append", "input_audio_buffer.append", "input_audio_buffer.commit"]);
      assert.equal(messages[0].session.audio.input.turn_detection.create_response, false);
      assert.deepEqual(Buffer.from(messages[1].audio, "base64"), Buffer.alloc(4800, 1));
      assert.deepEqual(Buffer.from(messages[2].audio, "base64"), Buffer.alloc(4800, 7));
    } finally {
      await hooks.get("session_shutdown")({}, ctx);
    }
  });
}

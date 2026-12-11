import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { voiceFixture } from "./fixtures/voice.mjs";

const extension = fileURLToPath(new URL("../extensions/index.ts", import.meta.url));

test("installed Pi reads its latest live assistant reply aloud and drains the playback", { timeout: 120_000 }, async (t) => {
  const model = process.env.EVERGREEN_E2E_MODEL;
  assert.ok(model, "Set EVERGREEN_E2E_MODEL to a configured Pi model for the live test.");
  const pcm = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]);
  const fixture = await voiceFixture(t, ({ type }, send) => {
    if (type !== "response.create") return;
    for (const part of [pcm.subarray(0, 4), pcm.subarray(4)]) {
      send({ type: "response.output_audio.delta", delta: part.toString("base64") });
    }
    send({ type: "response.done", response: { status: "completed" } });
  });
  const agentDir = join(fixture.dir, "agent");
  await mkdir(agentDir);
  // Keep the operator's model login/catalog but not their settings or extensions.
  const source = getAgentDir();
  for (const name of ["auth.json", "models-store.json"]) {
    await copyFile(join(source, name), join(agentDir, name)).catch(ignoreMissing);
  }
  const models = JSON.parse(await readFile(join(source, "models.json"), "utf8").catch((error) => {
    ignoreMissing(error);
    return "{}";
  }));
  models.providers ??= {};
  models.providers["evergreen-voice-fixture"] = {
    api: "openai-responses", baseUrl: fixture.baseUrl, apiKey: "fake-voice-key",
    models: [{ id: "voice-fixture" }],
  };
  await writeFile(join(agentDir, "models.json"), JSON.stringify(models));
  await writeFile(join(agentDir, "pi-voice.json"), JSON.stringify({ provider: "evergreen-voice-fixture" }));

  const pi = spawn(process.env.EVERGREEN_PI_BIN || "pi", [
    "--mode", "json", "--offline", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates",
    "--no-context-files", "--no-tools", "--no-session", "--model", model,
    "--extension", extension,
    "Reply with the single word Marigold.", "Now reply with the single word Kingfisher.", "/voice:read",
  ], { cwd: fixture.dir, env: { ...process.env, ...fixture.env, PI_CODING_AGENT_DIR: agentDir }, stdio: ["ignore", "pipe", "pipe"],
    timeout: 105_000, killSignal: "SIGKILL" });
  let stdout = "", stderr = "";
  pi.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  pi.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const [code, signal] = await once(pi, "close");
  assert.equal(code, 0, `Pi exited with ${code ?? signal}: ${stderr}`);
  assert.doesNotMatch(stderr, /Extension error|Failed to load extension/i);
  const replies = stdout.trim().split("\n").map((line) => JSON.parse(line))
    .filter((event) => event.type === "message_end" && event.message?.role === "assistant")
    .map((event) => event.message);
  assert.deepEqual(replies.map((reply) => reply.stopReason), ["stop", "stop"], "read-aloud must not start a third agent turn");
  const [first, latest] = replies.map((reply) => reply.content
    .filter((block) => block.type === "text").map((block) => block.text).join("\n").trim());
  assert.match(first, /marigold/i);
  assert.match(latest, /kingfisher/i);
  assert.notEqual(first, latest);

  assert.equal(fixture.connections.length, 1, `read-aloud should connect to the configured provider. Pi stderr: ${stderr}`);
  const { url, headers, messages } = fixture.connections[0];
  assert.equal(url, "/v1/realtime?model=gpt-realtime-2");
  assert.equal(headers.authorization, "Bearer fake-voice-key");
  assert.deepEqual(messages.map(({ type }) => type), ["session.update", "conversation.item.create", "response.create"]);
  assert.deepEqual(messages[0].session.output_modalities, ["audio"]);
  assert.deepEqual(messages[1].item.content, [{ type: "input_text", text: latest }]);
  assert.deepEqual(await readFile(fixture.playback), pcm);
});

function ignoreMissing(error) {
  if (error.code !== "ENOENT") throw error;
}

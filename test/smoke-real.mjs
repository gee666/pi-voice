/**
 * Live smoke test against the real OpenAI realtime API.
 * Requires a valid token in ~/.pi/agent/auth.json for the provider below.
 *
 * Usage: PI_VOICE_SMOKE=1 node test/smoke-real.mjs [provider] [voiceModel]
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const provider = process.argv[2] ?? "openai-codex";
const voiceModel = process.argv[3] ?? "gpt-realtime-2";

if (process.env.PI_VOICE_SMOKE !== "1") {
  console.log("Set PI_VOICE_SMOKE=1 to run the live smoke test.");
  process.exit(0);
}

const authPath = join(homedir(), ".pi/agent/auth.json");
const auth = JSON.parse(readFileSync(authPath, "utf8"));
const token = auth[provider]?.access;
if (!token) {
  console.error(`No token for provider "${provider}" in ${authPath}`);
  process.exit(1);
}

const { RealtimeVoiceSession } = await import("../extensions/realtime.ts");

let audioBytes = 0;
let responseStatus = "";
let failed = false;

const session = await RealtimeVoiceSession.connect({
  url: "wss://api.openai.com/v1/realtime",
  token,
  model: voiceModel,
  voice: "marin",
  instructions: "You are a friendly voice assistant. Reply briefly.",
  outputModalities: ["audio"],
  handlers: {
    onAudioChunk: (pcm) => { audioBytes += pcm.length; },
    onResponseDone: (status, error) => { responseStatus = status; if (status !== "completed") console.error("[response]", status, error ?? ""); },
    onError: (message) => { console.error("[error]", message); failed = true; },
  },
});

console.log("connected; asking the voice model for a greeting…");
session.sayText("Say hello in one short sentence.");

const deadline = Date.now() + 30000;
while (Date.now() < deadline && !responseStatus && !failed) {
  await new Promise((resolve) => setTimeout(resolve, 250));
}

session.close();

console.log("response status:", responseStatus || "(none)");
console.log("audio bytes:", audioBytes);

if (failed || audioBytes === 0 || responseStatus !== "completed") {
  console.error("SMOKE FAILED");
  process.exit(1);
}
console.log("SMOKE OK");
process.exit(0);
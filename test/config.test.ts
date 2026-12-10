import { test } from "node:test";
import assert from "node:assert/strict";

import { configCandidatePaths, DEFAULT_CONFIG, loadConfig, parseConfig } from "../extensions/config.ts";

function fakeFs(files: Record<string, string>) {
  return {
    fileExists: (p: string) => p in files,
    readFile: (p: string) => files[p],
  };
}

test("defaults when no config file exists", () => {
  const result = loadConfig("/proj", "/home/user", fakeFs({}));
  assert.deepEqual(result.config, DEFAULT_CONFIG);
  assert.equal(result.sourcePath, undefined);
  assert.equal(result.warnings.length, 0);
});

test("reads project-root pi-voice.json when trusted", () => {
  const fs = fakeFs({
    "/proj/pi-voice.json": JSON.stringify({ provider: "openai-dmitry", "max-wait": 45, "summary-model": "gpt-6-luna" }),
  });
  const result = loadConfig("/proj", "/home/user", { ...fs, projectTrusted: true });
  assert.equal(result.sourcePath, "/proj/pi-voice.json");
  assert.equal(result.config.provider, "openai-dmitry");
  assert.equal(result.config.maxWaitSeconds, 45);
  assert.equal(result.config.summaryModel, "gpt-6-luna");
  // unspecified keys keep defaults
  assert.equal(result.config.voiceModel, DEFAULT_CONFIG.voiceModel);
});

test("skips project-local files when project is not trusted", () => {
  const fs = fakeFs({
    "/proj/pi-voice.json": JSON.stringify({ provider: "untrusted-provider" }),
    "/home/user/.pi/agent/pi-voice.json": JSON.stringify({ provider: "global-agent" }),
  });
  const result = loadConfig("/proj", "/home/user", { ...fs, projectTrusted: false });
  assert.equal(result.sourcePath, "/home/user/.pi/agent/pi-voice.json");
  assert.equal(result.config.provider, "global-agent");
});

test("project .pi file beats global files", () => {
  const fs = fakeFs({
    "/proj/.pi/pi-voice.json": JSON.stringify({ provider: "project-dot-pi" }),
    "/home/user/.pi/agent/pi-voice.json": JSON.stringify({ provider: "global-agent" }),
  });
  const result = loadConfig("/proj", "/home/user", { ...fs, projectTrusted: true });
  assert.equal(result.sourcePath, "/proj/.pi/pi-voice.json");
  assert.equal(result.config.provider, "project-dot-pi");
});

test("global agent file beats global .pi file", () => {
  const fs = fakeFs({
    "/home/user/.pi/agent/pi-voice.json": JSON.stringify({ provider: "global-agent" }),
    "/home/user/.pi/pi-voice.json": JSON.stringify({ provider: "global-dot-pi" }),
  });
  const result = loadConfig("/proj", "/home/user", fs);
  assert.equal(result.sourcePath, "/home/user/.pi/agent/pi-voice.json");
  assert.equal(result.config.provider, "global-agent");
});

test("invalid JSON produces a warning and defaults when nothing else exists", () => {
  const fs = fakeFs({ "/proj/pi-voice.json": "{not json" });
  const result = loadConfig("/proj", "/home/user", { ...fs, projectTrusted: true });
  assert.equal(result.sourcePath, undefined);
  assert.deepEqual(result.config, DEFAULT_CONFIG);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /not valid JSON/);
});

test("invalid JSON in a higher-priority file falls through to the next valid one", () => {
  const fs = fakeFs({
    "/proj/pi-voice.json": "{not json",
    "/proj/.pi/pi-voice.json": "[1,2,3]",
    "/home/user/.pi/agent/pi-voice.json": JSON.stringify({ provider: "global-agent" }),
  });
  const result = loadConfig("/proj", "/home/user", { ...fs, projectTrusted: true });
  assert.equal(result.sourcePath, "/home/user/.pi/agent/pi-voice.json");
  assert.equal(result.config.provider, "global-agent");
  assert.equal(result.warnings.length, 2);
  assert.match(result.warnings[0], /not valid JSON/);
  assert.match(result.warnings[1], /must be a JSON object/);
});

test("non-object JSON produces warning and defaults", () => {
  const fs = fakeFs({ "/proj/pi-voice.json": "[1,2,3]" });
  const result = loadConfig("/proj", "/home/user", { ...fs, projectTrusted: true });
  assert.deepEqual(result.config, DEFAULT_CONFIG);
  assert.match(result.warnings[0], /must be a JSON object/);
});

test("agentDir (getAgentDir / PI_CODING_AGENT_DIR) replaces ~/.pi/agent", () => {
  const fs = fakeFs({ "/custom/agent/pi-voice.json": JSON.stringify({ provider: "moved" }) });
  const result = loadConfig("/proj", "/home/user", { ...fs, agentDir: "/custom/agent" });
  assert.equal(result.sourcePath, "/custom/agent/pi-voice.json");
  assert.equal(result.config.provider, "moved");
  assert.equal(configCandidatePaths("/proj", "/home/user", ".pi", "/custom/agent")[2], "/custom/agent/pi-voice.json");
});

test("max-wait accepts numbers and numeric strings, rejects bad values", () => {
  let warnings: string[] = [];
  let config = parseConfig({ "max-wait": "45" }, warnings);
  assert.equal(config.maxWaitSeconds, 45);
  assert.equal(warnings.length, 0);

  warnings = [];
  config = parseConfig({ "max-wait": -5 }, warnings);
  assert.equal(config.maxWaitSeconds, DEFAULT_CONFIG.maxWaitSeconds);
  assert.match(warnings[0], /max-wait/);

  warnings = [];
  config = parseConfig({ maxWait: 0 }, warnings);
  assert.equal(config.maxWaitSeconds, DEFAULT_CONFIG.maxWaitSeconds);
  assert.equal(warnings.length, 1);
});

test("camelCase aliases work alongside kebab-case", () => {
  const warnings: string[] = [];
  const config = parseConfig({ maxWait: 12, summaryModel: "custom-model", voiceModel: "gpt-realtime" }, warnings);
  assert.equal(config.maxWaitSeconds, 12);
  assert.equal(config.summaryModel, "custom-model");
  assert.equal(config.voiceModel, "gpt-realtime");
  assert.equal(warnings.length, 0);
});

test("bad field types warn and keep defaults", () => {
  const warnings: string[] = [];
  const config = parseConfig({ provider: 42, "summary-model": "" }, warnings);
  assert.equal(config.provider, DEFAULT_CONFIG.provider);
  assert.equal(config.summaryModel, DEFAULT_CONFIG.summaryModel);
  assert.equal(warnings.length, 2);
});

test("audio-backend validated", () => {
  let warnings: string[] = [];
  assert.equal(parseConfig({ "audio-backend": "pulse" }, warnings).audioBackend, "pulse");
  warnings = [];
  assert.equal(parseConfig({ "audio-backend": "coreaudio" }, warnings).audioBackend, undefined);
  assert.match(warnings[0], /audio-backend/);
});

test("config candidate paths are ordered project-first", () => {
  const paths = configCandidatePaths("/proj", "/home/user");
  assert.deepEqual(paths, [
    "/proj/pi-voice.json",
    "/proj/.pi/pi-voice.json",
    "/home/user/.pi/agent/pi-voice.json",
    "/home/user/.pi/pi-voice.json",
  ]);
});

test("custom config dir name is honored", () => {
  const paths = configCandidatePaths("/proj", "/home/user", ".pi-custom");
  assert.equal(paths[1], "/proj/.pi-custom/pi-voice.json");
  assert.equal(paths[2], "/home/user/.pi-custom/agent/pi-voice.json");
});
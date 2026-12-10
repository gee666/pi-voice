/**
 * pi-voice configuration: reads pi-voice.json from the project folder or the
 * global pi config folders and merges it over the defaults.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface PiVoiceConfig {
  /** Pi provider id whose token is used for voice + formatting. */
  provider: string;
  /** Max seconds of silence before listening always stops. */
  maxWaitSeconds: number;
  /** Model used to clean up dictated transcripts (config key "summary-model"). */
  summaryModel: string;
  /** Realtime voice model. */
  voiceModel: string;
  /** Output voice name. */
  voice: string;
  /** Input transcription model. */
  transcriptionModel: string;
  /** Optional microphone input device name (ffmpeg device id). */
  micDevice?: string;
  /** Optional speaker output device name (ffmpeg device id). */
  speakerDevice?: string;
  /** Optional audio backend override: "pulse" | "alsa". */
  audioBackend?: string;
  /** Optional realtime WebSocket URL override. */
  realtimeUrl?: string;
}

export const DEFAULT_CONFIG: PiVoiceConfig = {
  provider: "openai-codex",
  maxWaitSeconds: 30,
  summaryModel: "gpt-6-luna",
  voiceModel: "gpt-realtime-2",
  voice: "marin",
  transcriptionModel: "gpt-4o-transcribe",
};

export interface ConfigLoadResult {
  config: PiVoiceConfig;
  /** Path of the config file that was used, if any. */
  sourcePath?: string;
  warnings: string[];
}

export interface LoadConfigOptions {
  configDirName?: string;
  /** Project-local config files are only honored when the project is trusted. */
  projectTrusted?: boolean;
  /** pi's global agent dir (getAgentDir()); defaults to <home>/<configDirName>/agent. */
  agentDir?: string;
  readFile?: (path: string) => string;
  fileExists?: (path: string) => boolean;
}

/** Ordered config candidate paths; the first existing file wins. */
export function configCandidatePaths(cwd: string, home: string, configDirName = ".pi", agentDir?: string): string[] {
  return [
    join(cwd, "pi-voice.json"),
    join(cwd, configDirName, "pi-voice.json"),
    join(agentDir ?? join(home, configDirName, "agent"), "pi-voice.json"),
    join(home, configDirName, "pi-voice.json"),
  ];
}

type RawConfig = Record<string, unknown>;

function isPlainObject(value: unknown): value is RawConfig {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pickString(source: RawConfig, keys: string[], warnings: string[], keyLabel: string): string | undefined {
  for (const key of keys) {
    if (!(key in source)) continue;
    const value = source[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" || value.trim() === "") {
      warnings.push(`pi-voice.json: "${keyLabel}" must be a non-empty string, ignoring it.`);
      return undefined;
    }
    return value.trim();
  }
  return undefined;
}

function pickPositiveNumber(source: RawConfig, keys: string[], warnings: string[], keyLabel: string): number | undefined {
  for (const key of keys) {
    if (!(key in source)) continue;
    const value = source[key];
    if (value === undefined || value === null) continue;
    const num = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
    if (!Number.isFinite(num) || num <= 0) {
      warnings.push(`pi-voice.json: "${keyLabel}" must be a positive number, ignoring it.`);
      return undefined;
    }
    return num;
  }
  return undefined;
}

/** Parse a raw pi-voice.json object over the defaults, warning about bad fields. */
export function parseConfig(raw: RawConfig, warnings: string[]): PiVoiceConfig {
  const config: PiVoiceConfig = { ...DEFAULT_CONFIG };

  const provider = pickString(raw, ["provider"], warnings, "provider");
  if (provider !== undefined) config.provider = provider;

  const maxWait = pickPositiveNumber(raw, ["max-wait", "maxWait", "max_wait"], warnings, "max-wait");
  if (maxWait !== undefined) config.maxWaitSeconds = maxWait;

  const summaryModel = pickString(raw, ["summary-model", "summaryModel"], warnings, "summary-model");
  if (summaryModel !== undefined) config.summaryModel = summaryModel;

  const voiceModel = pickString(raw, ["voice-model", "voiceModel"], warnings, "voice-model");
  if (voiceModel !== undefined) config.voiceModel = voiceModel;

  const voice = pickString(raw, ["voice"], warnings, "voice");
  if (voice !== undefined) config.voice = voice;

  const transcriptionModel = pickString(raw, ["transcription-model", "transcriptionModel"], warnings, "transcription-model");
  if (transcriptionModel !== undefined) config.transcriptionModel = transcriptionModel;

  const micDevice = pickString(raw, ["mic-device", "micDevice"], warnings, "mic-device");
  if (micDevice !== undefined) config.micDevice = micDevice;

  const speakerDevice = pickString(raw, ["speaker-device", "speakerDevice"], warnings, "speaker-device");
  if (speakerDevice !== undefined) config.speakerDevice = speakerDevice;

  const audioBackend = pickString(raw, ["audio-backend", "audioBackend"], warnings, "audio-backend");
  if (audioBackend !== undefined) {
    if (audioBackend !== "pulse" && audioBackend !== "alsa") {
      warnings.push(`pi-voice.json: "audio-backend" must be "pulse" or "alsa", ignoring it.`);
    } else {
      config.audioBackend = audioBackend;
    }
  }

  const realtimeUrl = pickString(raw, ["realtime-url", "realtimeUrl"], warnings, "realtime-url");
  if (realtimeUrl !== undefined) config.realtimeUrl = realtimeUrl;

  return config;
}

/**
 * Load pi-voice.json from the first usable candidate location. Project-local
 * files are skipped when the project is not trusted. Never throws: a file with
 * bad JSON is skipped with a warning (the next candidate is tried), and bad
 * fields produce warnings and keep their defaults.
 */
export function loadConfig(
  cwd: string,
  home: string,
  options: LoadConfigOptions = {},
): ConfigLoadResult {
  const configDirName = options.configDirName ?? ".pi";
  const projectTrusted = options.projectTrusted ?? false;
  const fileExists = options.fileExists ?? ((p: string) => existsSync(p));
  const readFile = options.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const warnings: string[] = [];

  const candidates = configCandidatePaths(cwd, home, configDirName, options.agentDir);
  // The first two candidates are project-local; only honor them for trusted projects.
  const allowed = projectTrusted ? candidates : candidates.slice(2);

  for (const path of allowed) {
    let parsed: unknown;
    try {
      if (!fileExists(path)) continue;
      parsed = JSON.parse(readFile(path));
    } catch (error) {
      warnings.push(`pi-voice.json at ${path} is not valid JSON (${error instanceof Error ? error.message : String(error)}); ignoring it.`);
      continue;
    }
    if (!isPlainObject(parsed)) {
      warnings.push(`pi-voice.json at ${path} must be a JSON object; ignoring it.`);
      continue;
    }
    return { config: parseConfig(parsed, warnings), sourcePath: path, warnings };
  }

  return { config: { ...DEFAULT_CONFIG }, warnings };
}

/**
 * Microphone capture and speaker playback via ffmpeg.
 *
 * Backend order: pulse (WSLg/WSL and Linux desktops) then alsa. The device,
 * backend, and spawn function are injectable for testing.
 */
import { spawn } from "node:child_process";

export interface ChildLike {
  stdout: NodeJS.ReadableStream | null;
  stdin: {
    write(chunk: Buffer): boolean;
    end(): void;
    on(event: string, callback: (...args: never[]) => void): void;
  } | null;
  on(event: string, callback: (...args: never[]) => void): void;
  kill(): void;
}

export type SpawnLike = (command: string, args: string[]) => ChildLike;

export const defaultSpawn: SpawnLike = (command, args) =>
  spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] }) as unknown as ChildLike;

export type AudioBackend = "pulse" | "alsa";

export interface AudioIoOptions {
  device?: string;
  backend?: AudioBackend | "auto";
  sampleRate?: number;
  spawner?: SpawnLike;
  /** Grace period to detect an immediately failing backend (ms). Default 500. */
  startupGraceMs?: number;
  ffmpegCommand?: string;
}

function backendsFor(options: AudioIoOptions): AudioBackend[] {
  if (options.backend === "pulse" || options.backend === "alsa") return [options.backend];
  return ["pulse", "alsa"];
}

function recorderArgs(backend: AudioBackend, options: AudioIoOptions): string[] {
  return [
    "-hide_banner",
    "-loglevel", "error",
    "-f", backend,
    "-i", options.device || "default",
    "-ar", String(options.sampleRate ?? 24000),
    "-ac", "1",
    "-f", "s16le",
    "pipe:1",
  ];
}

function playerArgs(backend: AudioBackend, options: AudioIoOptions): string[] {
  return [
    "-hide_banner",
    "-loglevel", "error",
    "-f", "s16le",
    "-ar", String(options.sampleRate ?? 24000),
    "-ac", "1",
    "-i", "pipe:0",
    "-f", backend,
    options.device || "default",
  ];
}

/** Wait briefly; resolve true if the child is still alive (backend works). */
function survivesStartup(child: ChildLike, graceMs: number): Promise<{ alive: boolean; stderr: string }> {
  return new Promise((resolve) => {
    let stderr = "";
    let alive = true;
    child.on("error", () => { alive = false; });
    child.on("exit", () => { alive = false; });
    // Collect stderr for diagnostics without failing on normal output.
    const stream = (child as { stderr?: NodeJS.ReadableStream }).stderr;
    if (stream && typeof stream.on === "function") {
      stream.on("data", (chunk: unknown) => { stderr += String(chunk); });
    }
    setTimeout(() => resolve({ alive, stderr }), graceMs);
  });
}

/** Streaming microphone recorder emitting raw PCM chunks. */
export class MicRecorder {
  private stopped = false;
  private readonly child: ChildLike;
  private readonly onError?: (message: string) => void;

  private constructor(child: ChildLike, onError?: (message: string) => void) {
    this.child = child;
    this.onError = onError;
    child.on("exit", (code: unknown) => {
      if (!this.stopped && Number(code) !== 0) {
        this.onError?.(`Microphone capture stopped unexpectedly (exit ${String(code)}).`);
      }
    });
    child.on("error", (error: unknown) => {
      if (!this.stopped) this.onError?.(`Microphone error: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /** Start recording; tries pulse then alsa until one survives startup. */
  static async start(options: AudioIoOptions & { onChunk?(pcm: Buffer): void; onError?(message: string): void }): Promise<MicRecorder> {
    const spawner = options.spawner ?? defaultSpawn;
    const command = options.ffmpegCommand ?? "ffmpeg";
    const grace = options.startupGraceMs ?? 500;
    let lastFailure = "";

    for (const backend of backendsFor(options)) {
      const child = spawner(command, recorderArgs(backend, options));
      const startup = await survivesStartup(child, grace);
      if (startup.alive) {
        const recorder = new MicRecorder(child, options.onError);
        const stdout = child.stdout;
        if (stdout && typeof stdout.on === "function") {
          stdout.on("data", (chunk: unknown) => {
            if (!recorder.stopped && Buffer.isBuffer(chunk)) options.onChunk?.(chunk);
          });
        }
        return recorder;
      }
      lastFailure = startup.stderr.trim().split("\n").slice(-2).join(" ").slice(0, 200);
      try { child.kill(); } catch { /* ignore */ }
    }

    throw new Error(
      `No working audio input backend found (tried pulse, alsa).${lastFailure ? ` Last error: ${lastFailure}` : ""}`,
    );
  }

  stop(): void {
    this.stopped = true;
    try { this.child.kill(); } catch { /* ignore */ }
  }
}

/** Streaming speaker player accepting raw PCM writes. */
export class AudioPlayer {
  private stopped = false;
  private readonly donePromise: Promise<void>;
  private readonly child: ChildLike;

  private constructor(child: ChildLike, _onError?: (message: string) => void) {
    this.child = child;
    void _onError;
    this.donePromise = new Promise<void>((resolve) => {
      let resolved = false;
      const finish = () => { if (!resolved) { resolved = true; resolve(); } };
      child.on("exit", finish);
      child.on("error", finish);
      const stdin = child.stdin;
      if (stdin && typeof stdin.on === "function") {
        stdin.on("error", () => finish());
      }
    });
  }

  /** Start playback; tries pulse then alsa until one survives startup. */
  static async start(options: AudioIoOptions & { onError?: (message: string) => void }): Promise<AudioPlayer> {
    const spawner = options.spawner ?? defaultSpawn;
    const command = options.ffmpegCommand ?? "ffmpeg";
    const grace = options.startupGraceMs ?? 500;
    let lastFailure = "";

    for (const backend of backendsFor(options)) {
      const child = spawner(command, playerArgs(backend, options));
      const startup = await survivesStartup(child, grace);
      if (startup.alive) {
        const player = new AudioPlayer(child, options.onError);
        const stdin = child.stdin;
        if (stdin && typeof stdin.on === "function") {
          stdin.on("error", () => { /* handled via donePromise */ });
        }
        return player;
      }
      lastFailure = startup.stderr.trim().split("\n").slice(-2).join(" ").slice(0, 200);
      try { child.kill(); } catch { /* ignore */ }
    }

    throw new Error(
      `No working audio output backend found (tried pulse, alsa).${lastFailure ? ` Last error: ${lastFailure}` : ""}`,
    );
  }

  write(pcm: Buffer): void {
    if (this.stopped || pcm.length === 0) return;
    const stdin = this.child.stdin;
    if (!stdin) return;
    try {
      stdin.write(pcm);
    } catch {
      // stdin died; close handler settles donePromise.
    }
  }

  /** Signal end of audio so the player drains and exits. */
  endInput(): void {
    if (this.stopped) return;
    try { this.child.stdin?.end(); } catch { /* ignore */ }
  }

  /** Resolves when playback finishes (drained or killed). */
  done(): Promise<void> {
    return this.donePromise;
  }

  stop(): void {
    this.stopped = true;
    try { this.child.kill(); } catch { /* ignore */ }
  }
}
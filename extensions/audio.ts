/**
 * Microphone capture and speaker playback via ffmpeg.
 *
 * Backend order: pulse (WSLg/WSL and Linux desktops) then alsa. The device,
 * backend, and spawn function are injectable for testing.
 */
import { spawn } from "node:child_process";

export interface ChildLike {
  stdout: NodeJS.ReadableStream | null;
  stderr?: NodeJS.ReadableStream | null;
  stdin: {
    write(chunk: Buffer): boolean;
    end(): void;
    on(event: string, callback: (...args: never[]) => void): void;
  } | null;
  on(event: string, callback: (...args: never[]) => void): void;
  kill(signal?: NodeJS.Signals): void;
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

/** Bound on the stderr text kept for diagnostics. */
const STDERR_LIMIT = 4096;
/** Default bound on draining the mic after a graceful stop. */
const DEFAULT_DRAIN_MS = 500;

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

interface StartupResult {
  alive: boolean;
  stderr: string;
  /** Spawn error (e.g. ENOENT when ffmpeg is missing). */
  spawnError?: NodeJS.ErrnoException;
}

/** Wait briefly; resolve alive=true if the child is still running (backend works). */
function survivesStartup(child: ChildLike, graceMs: number): Promise<StartupResult> {
  return new Promise((resolve) => {
    let stderr = "";
    let alive = true;
    let collecting = true;
    let spawnError: NodeJS.ErrnoException | undefined;
    child.on("error", (error: unknown) => {
      alive = false;
      spawnError = error as NodeJS.ErrnoException;
    });
    child.on("exit", () => { alive = false; });
    // Always drain stderr so ffmpeg can never block on a full pipe, but only
    // keep (a bounded amount of) text during startup for diagnostics.
    const stream = child.stderr;
    if (stream && typeof stream.on === "function") {
      stream.on("data", (chunk: unknown) => {
        if (!collecting) return;
        stderr = (stderr + String(chunk)).slice(-STDERR_LIMIT);
      });
    }
    setTimeout(() => {
      collecting = false;
      resolve({ alive, stderr, spawnError });
    }, graceMs);
  });
}

function describeFailure(startup: StartupResult, command: string): string {
  if (startup.spawnError?.code === "ENOENT") return `ENOENT:${command}`;
  if (startup.spawnError) return startup.spawnError.message;
  return startup.stderr.trim().split("\n").slice(-2).join(" ").slice(0, 200);
}

function startupError(kind: "input" | "output", lastFailure: string): Error {
  if (lastFailure.startsWith("ENOENT:")) {
    const command = lastFailure.slice("ENOENT:".length);
    return new Error(`"${command}" was not found. Install ffmpeg and make sure it is on your PATH.`);
  }
  return new Error(
    `No working audio ${kind} backend found (tried pulse, alsa).${lastFailure ? ` Last error: ${lastFailure}` : ""}`,
  );
}

/** Grace period after SIGTERM before ffmpeg is force-killed. */
const KILL_GRACE_MS = 1000;

/**
 * Terminate ffmpeg reliably. ffmpeg only checks for SIGTERM between reads, so a
 * player blocked on an idle stdin pipe (or a mic on a stalled device) would
 * otherwise run forever: close stdin, send SIGTERM, then SIGKILL if needed.
 */
function terminate(child: ChildLike, hasExited: () => boolean): void {
  try { (child.stdin as { destroy?: () => void } | null)?.destroy?.(); } catch { /* ignore */ }
  try { child.kill("SIGTERM"); } catch { /* ignore */ }
  const timer = setTimeout(() => {
    if (!hasExited()) {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    }
  }, KILL_GRACE_MS);
  timer.unref?.();
}

function exitDescription(code: unknown, signal: unknown): string {
  return signal ? `signal ${String(signal)}` : `exit ${String(code)}`;
}

/** Streaming microphone recorder emitting raw PCM chunks. */
export class MicRecorder {
  private stopped = false;
  private stopping = false;
  private exited = false;
  private readonly exitWaiters: Array<() => void> = [];
  private readonly child: ChildLike;
  private readonly onError?: (message: string) => void;

  private constructor(child: ChildLike, onError?: (message: string) => void) {
    this.child = child;
    this.onError = onError;
    child.on("exit", (code: unknown, signal: unknown) => {
      this.exited = true;
      for (const resolve of this.exitWaiters.splice(0)) resolve();
      if (!this.stopped && !this.stopping && (code !== 0 || signal)) {
        this.onError?.(`Microphone capture stopped unexpectedly (${exitDescription(code, signal)}).`);
      }
    });
    child.on("error", (error: unknown) => {
      if (!this.stopped && !this.stopping) this.onError?.(`Microphone error: ${error instanceof Error ? error.message : String(error)}`);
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
          stdout.on("end", () => {
            recorder.exited = true;
            for (const resolve of recorder.exitWaiters.splice(0)) resolve();
          });
        }
        return recorder;
      }
      lastFailure = describeFailure(startup, command);
      try { child.kill(); } catch { /* ignore */ }
      if (lastFailure.startsWith("ENOENT:")) break; // no point trying another backend
    }

    throw startupError("input", lastFailure);
  }

  /** Stop immediately and drop any audio still in flight. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    terminate(this.child, () => this.exited);
  }

  /**
   * Stop gracefully: ask ffmpeg to finish (SIGINT), keep forwarding the audio it
   * flushes until stdout ends (bounded), then make sure it is gone.
   */
  async drainAndStop(timeoutMs = DEFAULT_DRAIN_MS): Promise<void> {
    if (this.stopped) return;
    this.stopping = true;
    if (!this.exited) {
      const finished = new Promise<void>((resolve) => this.exitWaiters.push(resolve));
      try { this.child.kill("SIGINT"); } catch { /* ignore */ }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        finished,
        new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
      ]);
      if (timer) clearTimeout(timer);
    }
    this.stop();
  }
}

/** Streaming speaker player accepting raw PCM writes. */
export class AudioPlayer {
  private stopped = false;
  private ending = false;
  private exited = false;
  private readonly donePromise: Promise<void>;
  private readonly child: ChildLike;

  private constructor(child: ChildLike, onError?: (message: string) => void) {
    this.child = child;
    this.donePromise = new Promise<void>((resolve) => {
      let resolved = false;
      const finish = () => { if (!resolved) { resolved = true; resolve(); } };
      child.on("exit", (code: unknown, signal: unknown) => {
        this.exited = true;
        if (!this.stopped && !(this.ending && code === 0)) {
          onError?.(`Speaker playback stopped unexpectedly (${exitDescription(code, signal)}).`);
        }
        finish();
      });
      child.on("error", (error: unknown) => {
        if (!this.stopped) onError?.(`Speaker error: ${error instanceof Error ? error.message : String(error)}`);
        finish();
      });
      const stdin = child.stdin;
      if (stdin && typeof stdin.on === "function") {
        // EPIPE etc.: ffmpeg died; the exit handler reports it.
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
      if (startup.alive) return new AudioPlayer(child, options.onError);
      lastFailure = describeFailure(startup, command);
      try { child.kill(); } catch { /* ignore */ }
      if (lastFailure.startsWith("ENOENT:")) break;
    }

    throw startupError("output", lastFailure);
  }

  write(pcm: Buffer): void {
    if (this.stopped || this.ending || pcm.length === 0) return;
    const stdin = this.child.stdin;
    if (!stdin) return;
    try {
      stdin.write(pcm);
    } catch {
      // stdin died; the exit/error handlers settle donePromise.
    }
  }

  /** Signal end of audio so the player drains and exits. */
  endInput(): void {
    if (this.stopped || this.ending) return;
    this.ending = true;
    try { this.child.stdin?.end(); } catch { /* ignore */ }
  }

  /** Resolves when playback finishes (drained or killed). */
  done(): Promise<void> {
    return this.donePromise;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    terminate(this.child, () => this.exited);
  }
}

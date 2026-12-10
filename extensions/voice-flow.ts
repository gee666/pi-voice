/**
 * Voice flow controller: orchestrates /voice:prompt and /voice:read.
 *
 * All I/O (websocket, recorder, player, model calls, UI) is injected so the
 * logic is fully unit-testable.
 */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { PiVoiceConfig } from "./config.ts";
import { deriveRealtimeUrl, resolveVoiceAuth, type VoiceModelRegistry } from "./auth.ts";
import type { RealtimeHandlers } from "./realtime.ts";
import type { AudioIoOptions } from "./audio.ts";
import { buildFormatInput, DICTATION_INSTRUCTIONS, FORMAT_SYSTEM_PROMPT, READ_ALOUD_INSTRUCTIONS } from "./prompts.ts";
import { messageText } from "./session-text.ts";

/** Slice of the realtime session the controller needs. */
export interface SessionLike {
  sendAudio(pcm: Buffer): void;
  sayText(text: string): void;
  /** Commit buffered input audio for transcription (optional for fakes). */
  commitInput?(): void;
  close(): void;
  isOpen(): boolean;
}

export interface RecorderLike {
  /** Stop immediately, dropping audio in flight. */
  stop(): void;
  /** Stop gracefully, forwarding the audio ffmpeg still flushes (bounded). */
  drainAndStop?(timeoutMs?: number): Promise<void>;
}

export interface PlayerLike {
  write(pcm: Buffer): void;
  endInput(): void;
  done(): Promise<void>;
  stop(): void;
}

export interface VoiceUi {
  notify(message: string, level?: "info" | "warning" | "error"): void;
  setWidget(lines: string[] | undefined): void;
  setStatus(text: string | undefined): void;
  paste(text: string): void;
}

export interface VoiceFlowDeps {
  config: PiVoiceConfig;
  registry: VoiceModelRegistry;
  ui: VoiceUi;
  connectSession(options: {
    url: string;
    token: string;
    headers?: Record<string, string>;
    model: string;
    voice: string;
    instructions: string;
    outputModalities: Array<"audio" | "text">;
    transcriptionModel: string;
    handlers: RealtimeHandlers;
  }): Promise<SessionLike>;
  startRecorder(options: AudioIoOptions & { onChunk(pcm: Buffer): void; onError(message: string): void }): Promise<RecorderLike>;
  startPlayer(options: AudioIoOptions & { onError(message: string): void }): Promise<PlayerLike>;
  now?(): number;
}

export type VoiceMode = "prompt" | "read";
type VoicePhase = "starting" | "listening" | "flushing" | "formatting" | "reading";

interface ActiveVoice {
  mode: VoiceMode;
  phase: VoicePhase;
  session?: SessionLike;
  recorder?: RecorderLike;
  player?: PlayerLike;
  watchdog?: ReturnType<typeof setInterval>;
  lastActivityAt: number;
  /** Server VAD reports speech in progress: never auto-stop mid-sentence. */
  speaking?: boolean;
  /** Set once the run was cancelled (Escape, /voice:stop while starting, shutdown, lost connection). */
  cancelled: boolean;
  /** Aborts the formatting model call. */
  abort: AbortController;
  /** Set when listening starts so Enter / auto-stop / /voice:stop run the real finalizer. */
  finalize?: () => Promise<void>;
  /** Wakes up waits (read-aloud playback) when the run is stopped. */
  stopResolve?: () => void;
}

const WATCHDOG_INTERVAL_MS = 250;
/** The realtime API rejects commits shorter than 100 ms (24 kHz s16le mono). */
const MIN_COMMIT_BYTES = 4800;
/** Upper bound on waiting for the last transcription after stopping. */
const FLUSH_TIMEOUT_MS = 10000;
const FLUSH_POLL_MS = 50;
/** Bound on draining the mic after Enter. */
const MIC_DRAIN_MS = 500;
/** Upper bound on waiting for the read-aloud response to be generated. */
const READ_RESPONSE_TIMEOUT_MS = 120000;
/** Extra time allowed for playback to drain beyond the audio's own length. */
const READ_DRAIN_SLACK_MS = 10000;
/** 24 kHz s16le mono. */
const PCM_BYTES_PER_MS = 48;

/**
 * Dictation transcript assembled per committed audio item, in speaking order.
 * Completed text wins; an item that never completes keeps its partial deltas,
 * so no spoken segment is ever dropped.
 */
export class DictationTranscript {
  private readonly order: string[] = [];
  private readonly items = new Map<string, { partial: string; final?: string }>();
  private anon = 0;

  private item(itemId: string | undefined): { partial: string; final?: string } {
    const id = itemId ?? `anon-${this.anon}`;
    let entry = this.items.get(id);
    if (!entry) {
      entry = { partial: "" };
      this.items.set(id, entry);
      this.order.push(id);
    }
    return entry;
  }

  /** Register the item at commit time so its position follows speaking order. */
  committed(itemId: string | undefined): void {
    if (itemId) this.item(itemId);
  }

  delta(itemId: string | undefined, text: string): void {
    this.item(itemId).partial += text;
  }

  done(itemId: string | undefined, text: string): void {
    this.item(itemId).final = text;
    if (!itemId) this.anon += 1;
  }

  failed(itemId: string | undefined): void {
    if (!itemId) this.anon += 1;
  }

  text(): string {
    return this.order
      .map((id) => {
        const entry = this.items.get(id)!;
        return (entry.final !== undefined && entry.final.trim() ? entry.final : entry.partial).trim();
      })
      .filter(Boolean)
      .join(" ");
  }
}

/**
 * Tracks input audio that has not been transcribed yet, so stopping does not
 * drop speech that server VAD has not committed (or transcribed) yet.
 */
export class InputTracker {
  private bytesSinceCommit = 0;
  private pending = 0;
  private awaitingCommit = false;

  audioSent(bytes: number): void {
    this.bytesSinceCommit += bytes;
  }

  committed(): void {
    this.bytesSinceCommit = 0;
    this.pending += 1;
    this.awaitingCommit = false;
  }

  transcriptSettled(): void {
    this.pending = Math.max(0, this.pending - 1);
  }

  emptyCommit(): void {
    this.awaitingCommit = false;
    this.bytesSinceCommit = 0;
  }

  /** Commit trailing audio and wait (bounded) for all pending transcriptions. */
  async flush(session: SessionLike, isCancelled: () => boolean = () => false, timeoutMs = FLUSH_TIMEOUT_MS): Promise<void> {
    if (!session.commitInput || !session.isOpen()) return;
    if (this.bytesSinceCommit >= MIN_COMMIT_BYTES) {
      this.awaitingCommit = true;
      session.commitInput();
    }
    const deadline = Date.now() + timeoutMs;
    while ((this.awaitingCommit || this.pending > 0) && session.isOpen() && !isCancelled() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, FLUSH_POLL_MS));
    }
  }
}

type ReadOutcome = { kind: "done" } | { kind: "failed"; message: string } | { kind: "stopped" } | { kind: "timeout" };

export class VoiceController {
  private active: ActiveVoice | null = null;
  private disposed = false;
  private readonly deps: VoiceFlowDeps;

  constructor(deps: VoiceFlowDeps) {
    this.deps = deps;
  }

  /** True from the moment a command starts until it has fully finished (including formatting). */
  get isActive(): boolean {
    return this.active !== null;
  }

  /** Configured provider id (for startup warnings and diagnostics). */
  get provider(): string {
    return this.deps.config.provider;
  }

  get mode(): VoiceMode | null {
    return this.active?.mode ?? null;
  }

  /** Whether Enter belongs to the controller right now (dictation only; read-aloud leaves Enter alone). */
  get wantsEnter(): boolean {
    return this.active?.mode === "prompt";
  }

  // ---------------------------------------------------------------- public

  /** /voice:prompt: listen, transcribe, format nicely, paste into the editor. */
  async startPrompt(): Promise<void> {
    if (this.disposed || this.active) return;
    const state = this.begin("prompt");
    const transcript = new DictationTranscript();
    const input = new InputTracker();

    try {
      const session = await this.connectForMode(state, DICTATION_INSTRUCTIONS, ["text"], {
        onUserTranscriptDelta: (text, itemId) => {
          transcript.delta(itemId, text);
          this.markActivity(state);
        },
        onUserTranscriptDone: (text, itemId) => {
          transcript.done(itemId, text);
          input.transcriptSettled();
          this.markActivity(state);
        },
        onUserTranscriptFailed: (message, itemId) => {
          transcript.failed(itemId);
          input.transcriptSettled();
          this.notify(`Transcription of one segment failed (${message}); keeping whatever text it produced.`, "warning");
        },
        onInputCommitted: (itemId) => {
          transcript.committed(itemId);
          input.committed();
        },
        onEmptyCommit: () => input.emptyCommit(),
        onSpeechStarted: () => {
          state.speaking = true;
          this.markActivity(state);
        },
        onSpeechStopped: () => {
          state.speaking = false;
          this.markActivity(state);
        },
        onError: (message) => {
          if (!this.isCancelled(state)) this.notify(`Voice error: ${message}`, "error");
        },
        onClosed: (code, reason) => this.connectionLost(state, code, reason),
      });
      if (!session) return; // failed or cancelled; already cleaned up

      const recorder = await this.deps.startRecorder({
        device: this.deps.config.micDevice,
        backend: this.backendOption(),
        onChunk: (pcm) => {
          input.audioSent(pcm.length);
          session.sendAudio(pcm);
        },
        onError: (message) => {
          if (!this.isCancelled(state)) this.notify(message, "warning");
        },
      }).catch((error: unknown) => {
        if (!this.isCancelled(state)) this.notify(errorText(error), "error");
        return null;
      });
      if (recorder) state.recorder = recorder;
      if (this.isCancelled(state)) {
        this.release(state);
        return;
      }
      if (!recorder) {
        this.end(state);
        return;
      }

      state.phase = "listening";
      this.showListeningWidget();
      state.finalize = () => this.finalizePrompt(state, input, transcript);
      this.startWatchdog(state);
    } catch (error) {
      if (!this.isCancelled(state)) this.notify(errorText(error), "error");
      this.end(state);
    }
  }

  /** /voice:read: read the given text aloud through the voice model. */
  async startRead(text: string): Promise<void> {
    if (this.disposed || this.active) return;
    const trimmed = text.trim();
    if (!trimmed) {
      this.notify("No assistant message to read yet.", "info");
      return;
    }
    const state = this.begin("read");

    let resolveStopped: () => void = () => {};
    const stopped = new Promise<ReadOutcome>((resolve) => { resolveStopped = () => resolve({ kind: "stopped" }); });
    state.stopResolve = resolveStopped;
    let settleResponse: (outcome: ReadOutcome) => void = () => {};
    const response = new Promise<ReadOutcome>((resolve) => { settleResponse = resolve; });
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const timeout = (ms: number) => new Promise<ReadOutcome>((resolve) => {
      const timer = setTimeout(() => resolve({ kind: "timeout" }), ms);
      timer.unref?.();
      timers.push(timer);
    });

    try {
      const player = await this.deps.startPlayer({
        device: this.deps.config.speakerDevice,
        backend: this.backendOption(),
        onError: (message) => {
          if (!this.isCancelled(state)) this.notify(message, "warning");
        },
      }).catch((error: unknown) => {
        if (!this.isCancelled(state)) this.notify(errorText(error), "error");
        return null;
      });
      if (player) state.player = player;
      if (this.isCancelled(state)) {
        this.release(state);
        return;
      }
      if (!player) {
        this.end(state);
        return;
      }

      let bytesPlayed = 0;
      const session = await this.connectForMode(state, READ_ALOUD_INSTRUCTIONS, ["audio"], {
        onAudioChunk: (pcm) => {
          bytesPlayed += pcm.length;
          player.write(pcm);
        },
        onResponseDone: (status, errorMessage) => {
          if (status === "completed") {
            player.endInput();
            settleResponse({ kind: "done" });
          } else {
            settleResponse({ kind: "failed", message: errorMessage ?? `the response was ${status}` });
          }
        },
        onError: (message) => settleResponse({ kind: "failed", message }),
        onClosed: (code, reason) => settleResponse({ kind: "failed", message: `the voice connection closed (${describeClose(code, reason)})` }),
      });
      if (!session) return; // failed or cancelled; already cleaned up

      state.phase = "reading";
      this.setWidget(["🔊 Reading aloud — press Escape (or /voice:stop) to stop"]);
      this.setStatus("voice: reading");
      session.sayText(trimmed);

      let outcome = await Promise.race([response, stopped, timeout(READ_RESPONSE_TIMEOUT_MS)]);
      if (outcome.kind === "done") {
        // Generation is faster than playback: allow the audio's own length to drain.
        const drainMs = Math.ceil(bytesPlayed / PCM_BYTES_PER_MS) + READ_DRAIN_SLACK_MS;
        outcome = await Promise.race([
          player.done().then((): ReadOutcome => ({ kind: "done" })),
          stopped,
          timeout(drainMs),
        ]);
      }
      if (outcome.kind === "stopped" || this.isCancelled(state)) {
        this.release(state);
        return;
      }
      this.end(state);
      if (outcome.kind === "failed") this.notify(`Reading failed: ${outcome.message}`, "warning");
      else if (outcome.kind === "timeout") this.notify("Reading took too long; stopped playback.", "warning");
    } catch (error) {
      if (!this.isCancelled(state)) this.notify(errorText(error), "error");
      this.end(state);
    } finally {
      for (const timer of timers) clearTimeout(timer);
    }
  }

  /** Enter pressed: stop listening and run formatting (dictation only). */
  handleEnter(): void {
    const state = this.active;
    if (!state || state.mode !== "prompt") return;
    if (state.phase === "listening") this.runFinalize(state);
    // Enter while starting/transcribing/formatting is swallowed on purpose.
  }

  /** Escape pressed: cancel without pasting (also while transcribing or formatting). */
  handleEscape(): void {
    const state = this.active;
    if (!state) return;
    this.cancel(state, cancelMessage(state));
  }

  /**
   * /voice:stop: finish dictation like Enter, stop read-aloud like Escape.
   * Returns false when nothing was active.
   */
  stop(): boolean {
    const state = this.active;
    if (!state) return false;
    if (state.mode === "prompt" && state.phase === "listening") this.runFinalize(state);
    else if (state.mode === "prompt" && (state.phase === "flushing" || state.phase === "formatting")) {
      // Already finishing; let it complete.
    } else this.cancel(state, cancelMessage(state));
    return true;
  }

  /** Silent cleanup for session shutdown. Later start* calls are ignored. */
  dispose(): void {
    this.disposed = true;
    const state = this.active;
    if (!state) return;
    state.cancelled = true;
    state.abort.abort();
    this.end(state);
  }

  // -------------------------------------------------------------- internals

  private begin(mode: VoiceMode): ActiveVoice {
    const state: ActiveVoice = {
      mode,
      phase: "starting",
      lastActivityAt: this.now(),
      cancelled: false,
      abort: new AbortController(),
    };
    this.active = state;
    return state;
  }

  private isCancelled(state: ActiveVoice): boolean {
    return state.cancelled || this.active !== state;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private backendOption(): AudioIoOptions["backend"] {
    const configured = this.deps.config.audioBackend;
    return configured === "pulse" || configured === "alsa" ? configured : "auto";
  }

  // UI calls never throw into the flow (pi may have torn the UI down).
  private notify(message: string, level: "info" | "warning" | "error"): void {
    try { this.deps.ui.notify(message, level); } catch { /* ignore */ }
  }

  private setWidget(lines: string[] | undefined): void {
    try { this.deps.ui.setWidget(lines); } catch { /* ignore */ }
  }

  private setStatus(text: string | undefined): void {
    try { this.deps.ui.setStatus(text); } catch { /* ignore */ }
  }

  private paste(text: string): void {
    try { this.deps.ui.paste(text); } catch { /* ignore */ }
  }

  private runFinalize(state: ActiveVoice): void {
    const finalize = state.finalize;
    if (!finalize) return;
    finalize().catch((error: unknown) => {
      if (!this.isCancelled(state)) this.notify(`Voice failed: ${errorText(error)}`, "error");
      this.end(state);
    });
  }

  private async connectForMode(
    state: ActiveVoice,
    instructions: string,
    outputModalities: Array<"audio" | "text">,
    handlers: RealtimeHandlers,
  ): Promise<SessionLike | null> {
    const config = this.deps.config;
    const auth = await resolveVoiceAuth(this.deps.registry, config.provider);
    if (this.isCancelled(state)) {
      this.release(state);
      return null;
    }
    if (!auth.ok) {
      this.notify(auth.error ?? "Voice provider not found.", "warning");
      this.end(state);
      return null;
    }
    const url = deriveRealtimeUrl(config.provider, { baseUrl: auth.baseUrl }, config, config.voiceModel);
    if (!url) {
      this.notify(
        `No realtime voice endpoint for provider "${config.provider}": it is not openai/openai-codex and has no usable base URL. Set "realtime-url" in pi-voice.json.`,
        "warning",
      );
      this.end(state);
      return null;
    }
    let session: SessionLike;
    try {
      session = await this.deps.connectSession({
        url,
        token: auth.token as string,
        headers: auth.headers,
        model: config.voiceModel,
        voice: config.voice,
        instructions,
        outputModalities,
        transcriptionModel: config.transcriptionModel,
        handlers,
      });
    } catch (error) {
      if (this.isCancelled(state)) this.release(state);
      else {
        this.notify(errorText(error), "error");
        this.end(state);
      }
      return null;
    }
    state.session = session;
    if (this.isCancelled(state)) {
      this.release(state);
      return null;
    }
    return session;
  }

  /** The realtime connection closed on its own during dictation. */
  private connectionLost(state: ActiveVoice, code: number, reason: string): void {
    if (this.isCancelled(state)) return;
    const what = `Voice connection closed (${describeClose(code, reason)})`;
    if (state.phase === "listening") {
      this.notify(`${what}. Using what was captured so far.`, "warning");
      this.runFinalize(state);
    } else if (state.phase === "starting") {
      this.cancel(state, `${what} while starting.`, "warning");
    }
    // flushing: the flush loop ends on its own; formatting: the session is no longer needed.
  }

  private showListeningWidget(): void {
    const maxWait = this.deps.config.maxWaitSeconds;
    this.setWidget([
      "🎙️ Listening — speak now",
      `Press Enter (or /voice:stop) to finish · Escape cancels · auto-stops after ${formatSeconds(maxWait)} of silence`,
    ]);
    this.setStatus("voice: listening");
  }

  private markActivity(state: ActiveVoice): void {
    if (this.active === state) state.lastActivityAt = this.now();
  }

  private startWatchdog(state: ActiveVoice): void {
    const maxWaitMs = this.deps.config.maxWaitSeconds * 1000;
    state.watchdog = setInterval(() => {
      if (this.isCancelled(state) || state.phase !== "listening") return;
      if (state.speaking) {
        state.lastActivityAt = this.now();
        return;
      }
      if (this.now() - state.lastActivityAt >= maxWaitMs) this.runFinalize(state);
    }, WATCHDOG_INTERVAL_MS);
  }

  private async finalizePrompt(state: ActiveVoice, input: InputTracker, transcript: DictationTranscript): Promise<void> {
    if (state.phase !== "listening" || this.isCancelled(state)) return;
    state.phase = "flushing";
    if (state.watchdog) clearInterval(state.watchdog);
    this.setWidget(["✍️ Transcribing… (Escape to cancel)"]);
    this.setStatus("voice: transcribing");

    // Stop the mic gracefully so the last word still reaches the session.
    const recorder = state.recorder;
    if (recorder?.drainAndStop) await recorder.drainAndStop(MIC_DRAIN_MS);
    else recorder?.stop();
    if (this.isCancelled(state)) return;

    if (state.session) await input.flush(state.session, () => this.isCancelled(state));
    if (this.isCancelled(state)) return;
    try { state.session?.close(); } catch { /* ignore */ }

    const text = transcript.text();
    if (!text.trim()) {
      this.end(state);
      this.notify("I didn't catch anything. Try /voice:prompt again and speak a bit louder.", "info");
      return;
    }

    state.phase = "formatting";
    this.setWidget(["✨ Formatting… (Escape to cancel)"]);
    this.setStatus("voice: formatting");
    const cleaned = await this.runModel(state, FORMAT_SYSTEM_PROMPT, buildFormatInput(text), text);
    if (cleaned === undefined || this.isCancelled(state)) return;
    this.end(state);
    this.paste(cleaned);
  }

  /**
   * Run the formatting model. Returns the raw fallback on any model failure,
   * or undefined when the run was cancelled (nothing must be pasted).
   */
  private async runModel(state: ActiveVoice, systemPrompt: string, userInput: string, fallback: string): Promise<string | undefined> {
    const config = this.deps.config;
    const model = this.deps.registry.find(config.provider, config.summaryModel);
    if (!model) {
      this.notify(
        `Formatting model "${config.summaryModel}" not found on provider "${config.provider}" — pasting the raw transcript instead.`,
        "warning",
      );
      return fallback;
    }
    const signal = state.abort.signal;
    let message: AssistantMessage;
    try {
      message = await this.deps.registry.complete(
        model,
        {
          systemPrompt,
          messages: [{ role: "user", content: [{ type: "text", text: userInput }], timestamp: Date.now() }],
        },
        { signal },
      );
    } catch (error) {
      if (signal.aborted || this.isCancelled(state)) return undefined;
      this.notify(`Formatting model failed (${errorText(error)}) — pasting the raw transcript instead.`, "warning");
      return fallback;
    }
    if (signal.aborted || this.isCancelled(state)) return undefined;
    if (message.stopReason !== "stop") {
      this.notify(
        `Formatting model failed (${message.errorMessage ?? message.stopReason}) — pasting the raw transcript instead.`,
        "warning",
      );
      return fallback;
    }
    const text = messageText(message.content);
    if (!text) {
      this.notify("Formatting model returned an empty result — pasting the raw transcript instead.", "warning");
      return fallback;
    }
    return text;
  }

  private cancel(state: ActiveVoice, message: string, level: "info" | "warning" = "info"): void {
    if (state.cancelled) return;
    state.cancelled = true;
    state.abort.abort();
    this.end(state);
    this.notify(message, level);
  }

  /** Stop every resource of the run. Does not touch the active slot or the UI. */
  private release(state: ActiveVoice): void {
    if (state.watchdog) clearInterval(state.watchdog);
    state.watchdog = undefined;
    try { state.recorder?.stop(); } catch { /* ignore */ }
    try { state.player?.stop(); } catch { /* ignore */ }
    try { state.session?.close(); } catch { /* ignore */ }
    state.stopResolve?.();
  }

  /** Release resources and, if this run still owns the controller, free it and clear the UI. */
  private end(state: ActiveVoice): void {
    this.release(state);
    if (this.active === state) {
      this.active = null;
      this.setWidget(undefined);
      this.setStatus(undefined);
    }
  }
}

function cancelMessage(state: ActiveVoice): string {
  if (state.mode === "read") return "Reading stopped.";
  if (state.phase === "formatting") return "Formatting cancelled; nothing was pasted.";
  return "Voice cancelled.";
}

function describeClose(code: number, reason: string): string {
  return reason ? `${code}: ${reason}` : String(code);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Human-readable duration for the listening widget. */
export function formatSeconds(seconds: number): string {
  if (seconds < 60) return `${Number(seconds.toFixed(1))}s`;
  const rounded = Math.round(seconds);
  return rounded % 60 === 0 ? `${rounded / 60} min` : `${rounded}s`;
}

/**
 * Voice flow controller: orchestrates /voice:prompt, /voice:read, and /voice:talk.
 *
 * All I/O (websocket, recorder, player, model calls, UI) is injected so the
 * logic is fully unit-testable.
 */
import type { PiVoiceConfig } from "./config.ts";
import { deriveRealtimeUrl, resolveVoiceAuth, type VoiceModelRegistry } from "./auth.ts";
import type { RealtimeHandlers, RealtimeSocketFactory } from "./realtime.ts";
import type { AudioIoOptions } from "./audio.ts";
import {
  buildFormatInput,
  buildSummarizeInput,
  DICTATION_INSTRUCTIONS,
  FORMAT_SYSTEM_PROMPT,
  READ_ALOUD_INSTRUCTIONS,
  SUMMARIZE_SYSTEM_PROMPT,
  TALK_INSTRUCTIONS,
  type TranscriptTurn,
} from "./prompts.ts";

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
  stop(): void;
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
    model: string;
    voice: string;
    instructions: string;
    outputModalities: Array<"audio" | "text">;
    /** False for dictation: transcribe only, never start a model response. */
    autoRespond?: boolean;
    transcriptionModel: string;
    handlers: RealtimeHandlers;
    wsFactory?: RealtimeSocketFactory;
  }): Promise<SessionLike>;
  startRecorder(options: AudioIoOptions & { onChunk(pcm: Buffer): void; onError(message: string): void }): Promise<RecorderLike>;
  startPlayer(options: AudioIoOptions & { onError(message: string): void }): Promise<PlayerLike>;
  /** Extract the text of an assistant message produced by registry.complete(). */
  extractText(message: unknown): string;
  now?(): number;
}

export type VoiceMode = "prompt" | "read" | "talk";

interface ActiveVoice {
  mode: VoiceMode;
  session?: SessionLike;
  recorder?: RecorderLike;
  player?: PlayerLike;
  watchdog?: ReturnType<typeof setInterval>;
  lastActivityAt: number;
  finished: boolean;
  /** Set by the start* methods so Enter/Escape run the real finalizer. */
  finalize?: () => Promise<void>;
  /** Resolved when the session is stopped/cancelled so awaits can settle. */
  stopResolve?: () => void;
  /** True while waiting for the final transcription after Enter/auto-stop. */
  flushing?: boolean;
}

const WATCHDOG_INTERVAL_MS = 250;
/** The realtime API rejects commits shorter than 100 ms (24 kHz s16le mono). */
const MIN_COMMIT_BYTES = 4800;
/** Upper bound on waiting for the last transcription after stopping. */
const FLUSH_TIMEOUT_MS = 10000;
const FLUSH_POLL_MS = 50;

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
  async flush(session: SessionLike, timeoutMs = FLUSH_TIMEOUT_MS): Promise<void> {
    if (!session.commitInput || !session.isOpen()) return;
    if (this.bytesSinceCommit >= MIN_COMMIT_BYTES) {
      this.awaitingCommit = true;
      session.commitInput();
    }
    const deadline = Date.now() + timeoutMs;
    while ((this.awaitingCommit || this.pending > 0) && session.isOpen() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, FLUSH_POLL_MS));
    }
  }
}

export class VoiceController {
  private active: ActiveVoice | null = null;
  private readonly deps: VoiceFlowDeps;

  constructor(deps: VoiceFlowDeps) {
    this.deps = deps;
  }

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

  // ---------------------------------------------------------------- public

  /** /voice:prompt — listen, transcribe, format nicely, paste into the editor. */
  async startPrompt(): Promise<void> {
    const state: ActiveVoice = { mode: "prompt", lastActivityAt: this.now(), finished: false };
    this.active = state;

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
        onUserTranscriptFailed: (message) => {
          input.transcriptSettled();
          this.deps.ui.notify(`Transcription of one segment failed (${message}); using its partial text.`, "warning");
        },
        onInputCommitted: (itemId) => {
          transcript.committed(itemId);
          input.committed();
        },
        onEmptyCommit: () => input.emptyCommit(),
        onSpeechStarted: () => this.markActivity(state),
        onSpeechStopped: () => this.markActivity(state),
        onError: (message) => this.deps.ui.notify(`Voice error: ${message}`, "error"),
      }, false);
      if (!session) return; // connect failed; warning already shown
      state.session = session;

      const recorder = await this.deps.startRecorder({
        device: this.deps.config.micDevice,
        backend: this.backendOption(),
        onChunk: (pcm) => {
          input.audioSent(pcm.length);
          session.sendAudio(pcm);
        },
        onError: (message) => this.deps.ui.notify(message, "warning"),
      }).catch((error: unknown) => {
        this.deps.ui.notify(error instanceof Error ? error.message : String(error), "error");
        return null;
      });
      if (!recorder) {
        await this.teardown(state);
        return;
      }
      state.recorder = recorder;

      this.showListeningWidget(state, "🎙️ Listening — speak now");
      const finalize = () => this.finalizePrompt(state, input, () => ({ transcript: transcript.text() }));
      state.finalize = finalize;
      this.startWatchdog(state, finalize);
    } catch (error) {
      this.deps.ui.notify(error instanceof Error ? error.message : String(error), "error");
      await this.teardown(state);
    }
  }

  /** /voice:read — read the given text aloud through the voice model. */
  async startRead(text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) {
      this.deps.ui.notify("No assistant message to read yet.", "info");
      return;
    }
    const state: ActiveVoice = { mode: "read", lastActivityAt: this.now(), finished: false };
    this.active = state;

    let resolveStopped: () => void = () => {};
    const stoppedPromise = new Promise<"stopped">((resolve) => { resolveStopped = () => resolve("stopped"); });
    state.stopResolve = resolveStopped;

    try {
      const player = await this.deps.startPlayer({
        device: this.deps.config.speakerDevice,
        backend: this.backendOption(),
        onError: (message) => this.deps.ui.notify(message, "warning"),
      }).catch((error: unknown) => {
        this.deps.ui.notify(error instanceof Error ? error.message : String(error), "error");
        return null;
      });
      if (!player) {
        await this.teardown(state);
        return;
      }
      state.player = player;

      let responseDone = false;
      let resolveResponseDone: () => void = () => {};
      const responseDonePromise = new Promise<void>((resolve) => { resolveResponseDone = resolve; });

      const session = await this.connectForMode(state, READ_ALOUD_INSTRUCTIONS, ["audio"], {
        onAudioChunk: (pcm) => player.write(pcm),
        onResponseDone: () => {
          responseDone = true;
          player.endInput();
          resolveResponseDone();
        },
        onError: (message) => this.deps.ui.notify(`Voice error: ${message}`, "error"),
      });
      if (!session) {
        player.stop();
        return;
      }
      state.session = session;

      this.deps.ui.setWidget(["🔊 Reading aloud — press Escape to stop"]);
      this.deps.ui.setStatus("voice: reading");

      session.sayText(trimmed);

      // Wait for the model to finish, then drain playback (bounded). Any stop
      // (Enter/Escape/shutdown) settles the race through stoppedPromise.
      const timeoutHandle = setTimeout(() => {}, 0); // keep timer style consistent
      clearTimeout(timeoutHandle);
      const doneRace = await Promise.race([
        responseDonePromise.then(() => player.done()),
        stoppedPromise,
        new Promise<"timeout">((resolve) => {
          const t = setTimeout(() => resolve("timeout"), 120000);
          t.unref?.();
        }),
      ]);
      if (doneRace === "timeout") {
        this.deps.ui.notify("Reading took too long; stopped playback.", "warning");
      } else if (!responseDone && !state.finished) {
        // Session closed early without response.done (error or disconnect).
      }
      if (!state.finished) {
        state.finished = true;
        this.clearUi(state);
        await this.teardown(state);
      }
    } catch (error) {
      this.deps.ui.notify(error instanceof Error ? error.message : String(error), "error");
      await this.teardown(state);
    }
  }

  /** /voice:talk — live duplex conversation; summarize on stop and paste. */
  async startTalk(): Promise<void> {
    const state: ActiveVoice = { mode: "talk", lastActivityAt: this.now(), finished: false };
    this.active = state;

    const turns: TranscriptTurn[] = [];
    let currentAssistant = "";
    const input = new InputTracker();
    // User turns get their slot when the audio is committed (before the
    // assistant replies), so late transcriptions keep conversation order.
    const userTurns = new Map<string, { turn: TranscriptTurn; partial: string; final: boolean }>();
    let anonUser = 0;
    const userTurn = (itemId: string | undefined) => {
      const id = itemId ?? `anon-${anonUser}`;
      let entry = userTurns.get(id);
      if (!entry) {
        entry = { turn: { role: "user", text: "" }, partial: "", final: false };
        userTurns.set(id, entry);
        turns.push(entry.turn);
      }
      return entry;
    };

    const flushUser = () => {
      // Segments that never completed keep their partial transcription.
      for (const entry of userTurns.values()) {
        if (!entry.final || !entry.turn.text.trim()) entry.turn.text = entry.partial.trim();
      }
      for (let i = turns.length - 1; i >= 0; i -= 1) {
        if (!turns[i].text.trim()) turns.splice(i, 1);
      }
    };
    const flushAssistant = () => {
      const text = currentAssistant.trim();
      currentAssistant = "";
      if (text) turns.push({ role: "assistant", text });
    };

    try {
      const player = await this.deps.startPlayer({
        device: this.deps.config.speakerDevice,
        backend: this.backendOption(),
        onError: (message) => this.deps.ui.notify(message, "warning"),
      }).catch((error: unknown) => {
        this.deps.ui.notify(error instanceof Error ? error.message : String(error), "error");
        return null;
      });
      if (!player) {
        await this.teardown(state);
        return;
      }
      state.player = player;

      const session = await this.connectForMode(state, TALK_INSTRUCTIONS, ["audio"], {
        onUserTranscriptDelta: (text, itemId) => {
          userTurn(itemId).partial += text;
          this.markActivity(state);
        },
        onUserTranscriptDone: (text, itemId) => {
          const entry = userTurn(itemId);
          entry.turn.text = text.trim();
          entry.final = true;
          if (!itemId) anonUser += 1;
          input.transcriptSettled();
          this.markActivity(state);
        },
        onUserTranscriptFailed: () => input.transcriptSettled(),
        onInputCommitted: (itemId) => {
          if (itemId) userTurn(itemId);
          input.committed();
        },
        onEmptyCommit: () => input.emptyCommit(),
        onAssistantTranscriptDelta: (text) => {
          if (state.finished) return; // reply to the final commit is never played
          currentAssistant += text;
          this.markActivity(state);
        },
        onAssistantTranscriptDone: (text) => {
          if (state.finished) return;
          if (text.trim()) {
            currentAssistant = "";
            turns.push({ role: "assistant", text: text.trim() });
          }
          this.markActivity(state);
        },
        onAudioChunk: (pcm) => player.write(pcm),
        onSpeechStarted: () => this.markActivity(state),
        onSpeechStopped: () => this.markActivity(state),
        onError: (message) => this.deps.ui.notify(`Voice error: ${message}`, "error"),
      });
      if (!session) {
        player.stop();
        return;
      }
      state.session = session;

      const recorder = await this.deps.startRecorder({
        device: this.deps.config.micDevice,
        backend: this.backendOption(),
        onChunk: (pcm) => {
          input.audioSent(pcm.length);
          session.sendAudio(pcm);
        },
        onError: (message) => this.deps.ui.notify(message, "warning"),
      }).catch((error: unknown) => {
        this.deps.ui.notify(error instanceof Error ? error.message : String(error), "error");
        return null;
      });
      if (!recorder) {
        player.stop();
        await this.teardown(state);
        return;
      }
      state.recorder = recorder;

      this.showListeningWidget(state, "💬 Voice conversation — talk away");
      const finalize = () => this.finalizeTalk(state, input, { turns, flushUser, flushAssistant });
      state.finalize = finalize;
      this.startWatchdog(state, finalize);
    } catch (error) {
      this.deps.ui.notify(error instanceof Error ? error.message : String(error), "error");
      await this.teardown(state);
    }
  }

  /** Enter pressed: stop listening and run formatting/summarization. */
  handleEnter(): void {
    const state = this.active;
    if (!state || state.finished) return;
    if (state.finalize) void state.finalize();
    else this.cancel("Voice stopped.");
  }

  /** Escape pressed: cancel without formatting (also while transcribing). */
  handleEscape(): void {
    const state = this.active;
    if (!state || (state.finished && !state.flushing)) return;
    this.cancel(state.mode === "read" ? "Reading stopped." : "Voice cancelled.");
  }

  /** Silent cleanup for session shutdown. */
  dispose(): void {
    const state = this.active;
    if (!state) return;
    state.finished = true;
    void this.teardown(state);
    this.active = null;
    this.clearUi(state);
    state.stopResolve?.();
  }

  // -------------------------------------------------------------- internals

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private backendOption(): AudioIoOptions["backend"] {
    const configured = this.deps.config.audioBackend;
    return configured === "pulse" || configured === "alsa" ? configured : "auto";
  }

  private async connectForMode(
    state: ActiveVoice,
    instructions: string,
    outputModalities: Array<"audio" | "text">,
    handlers: RealtimeHandlers,
    autoRespond = true,
  ): Promise<SessionLike | null> {
    const config = this.deps.config;
    const auth = await resolveVoiceAuth(this.deps.registry, config.provider);
    if (!auth.ok) {
      this.deps.ui.notify(auth.error ?? "Voice provider not found.", "warning");
      await this.teardown(state);
      return null;
    }
    const url = deriveRealtimeUrl(config.provider, { baseUrl: undefined }, config, config.voiceModel);
    try {
      return await this.deps.connectSession({
        url,
        token: auth.token as string,
        model: config.voiceModel,
        voice: config.voice,
        instructions,
        outputModalities,
        autoRespond,
        transcriptionModel: config.transcriptionModel,
        handlers,
      });
    } catch (error) {
      this.deps.ui.notify(error instanceof Error ? error.message : String(error), "error");
      await this.teardown(state);
      return null;
    }
  }

  private showListeningWidget(state: ActiveVoice, headline: string): void {
    const maxWait = this.deps.config.maxWaitSeconds;
    this.deps.ui.setWidget([
      headline,
      `Press Enter to stop · auto-stops after ${formatSeconds(maxWait)} of silence`,
    ]);
    this.deps.ui.setStatus(`voice: ${state.mode === "talk" ? "talking" : "listening"}`);
  }

  private markActivity(state: ActiveVoice): void {
    if (this.active === state) state.lastActivityAt = this.now();
  }

  private startWatchdog(state: ActiveVoice, onTimeout: () => void): void {
    const maxWaitMs = this.deps.config.maxWaitSeconds * 1000;
    state.watchdog = setInterval(() => {
      if (this.active !== state || state.finished) return;
      if (this.now() - state.lastActivityAt >= maxWaitMs) {
        onTimeout();
      }
    }, WATCHDOG_INTERVAL_MS);
  }

  /**
   * Stop the mic, commit trailing audio, and wait for its transcription.
   * Returns false when the user cancelled (Escape) while waiting.
   */
  private async stopAndFlush(state: ActiveVoice, input: InputTracker): Promise<boolean> {
    try { state.recorder?.stop(); } catch { /* ignore */ }
    if (state.watchdog) clearInterval(state.watchdog);
    if (state.session) {
      state.flushing = true;
      this.deps.ui.setWidget(["✍️ Transcribing… (Escape to cancel)"]);
      this.deps.ui.setStatus("voice: transcribing");
      await input.flush(state.session);
      state.flushing = false;
    }
    return this.active === state;
  }

  private async finalizePrompt(
    state: ActiveVoice,
    input: InputTracker,
    getTranscript: () => { transcript: string },
  ): Promise<void> {
    if (state.finished) return;
    state.finished = true;
    if (!(await this.stopAndFlush(state, input))) return;
    this.clearUi(state);
    await this.teardown(state);

    const { transcript } = getTranscript();
    if (!transcript.trim()) {
      this.deps.ui.notify("I didn't catch anything. Try /voice:prompt again and speak a bit louder.", "info");
      return;
    }

    const cleaned = await this.runModel(FORMAT_SYSTEM_PROMPT, buildFormatInput(transcript), transcript);
    this.deps.ui.paste(cleaned);
  }

  private async finalizeTalk(
    state: ActiveVoice,
    input: InputTracker,
    context: { turns: TranscriptTurn[]; flushUser: () => void; flushAssistant: () => void },
  ): Promise<void> {
    if (state.finished) return;
    state.finished = true;
    try { state.player?.stop(); } catch { /* ignore */ }
    if (!(await this.stopAndFlush(state, input))) return;
    this.clearUi(state);
    await this.teardown(state);

    context.flushUser();
    context.flushAssistant();
    if (context.turns.length === 0) {
      this.deps.ui.notify("Nothing was captured from the conversation.", "info");
      return;
    }

    const transcript = buildSummarizeInput(context.turns);
    const summary = await this.runModel(SUMMARIZE_SYSTEM_PROMPT, transcript, buildTranscriptFallback(context.turns));
    this.deps.ui.paste(summary);
  }

  /** Run the summary model with a raw-text fallback on any failure. */
  private async runModel(systemPrompt: string, userInput: string, fallback: string): Promise<string> {
    const config = this.deps.config;
    const model = this.deps.registry.find(config.provider, config.summaryModel);
    if (!model) {
      this.deps.ui.notify(
        `Summary model "${config.summaryModel}" not found on provider "${config.provider}" — pasting raw text instead.`,
        "warning",
      );
      return fallback;
    }
    try {
      const message = await this.deps.registry.complete(model, {
        systemPrompt,
        messages: [{ role: "user", content: [{ type: "text", text: userInput }] }],
      });
      const text = this.deps.extractText(message).trim();
      if (!text) {
        this.deps.ui.notify("Summary model returned an empty result — pasting raw text instead.", "warning");
        return fallback;
      }
      return text;
    } catch (error) {
      this.deps.ui.notify(
        `Summary model failed (${error instanceof Error ? error.message : String(error)}) — pasting raw text instead.`,
        "warning",
      );
      return fallback;
    }
  }

  private cancel(message: string): void {
    const state = this.active;
    if (!state) return;
    state.finished = true;
    state.flushing = false;
    this.clearUi(state);
    void this.teardown(state);
    state.stopResolve?.();
    this.deps.ui.notify(message, "info");
  }

  private clearUi(state: ActiveVoice): void {
    if (state.watchdog) clearInterval(state.watchdog);
    this.deps.ui.setWidget(undefined);
    this.deps.ui.setStatus(undefined);
  }

  private async teardown(state: ActiveVoice): Promise<void> {
    if (state.watchdog) clearInterval(state.watchdog);
    try { state.recorder?.stop(); } catch { /* ignore */ }
    try { state.player?.stop(); } catch { /* ignore */ }
    try { state.session?.close(); } catch { /* ignore */ }
    state.stopResolve?.();
    if (this.active === state) this.active = null;
  }
}

function formatSeconds(seconds: number): string {
  return seconds >= 60 ? `${Math.round(seconds / 60)} min` : `${Math.round(seconds)}s`;
}

function buildTranscriptFallback(turns: TranscriptTurn[]): string {
  return turns.map((turn) => `${turn.role === "user" ? "User" : "Assistant"}: ${turn.text}`).join("\n");
}
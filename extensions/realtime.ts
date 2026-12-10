/**
 * Realtime voice session over the OpenAI realtime WebSocket API (v1 protocol,
 * verified working with both `openai` and `openai-codex` subscription tokens).
 *
 * Audio format: 16-bit PCM, mono, 24 kHz, base64 on the wire.
 */

/** Minimal WebSocket surface the session uses (ws or a test fake). */
export interface RealtimeSocket {
  send(data: string): void;
  close(): void;
  on(event: string, callback: (...args: never[]) => void): void;
}

export type RealtimeSocketFactory = (url: string, options: { headers: Record<string, string> }) => RealtimeSocket | Promise<RealtimeSocket>;

export interface RealtimeHandlers {
  /** itemId identifies the committed audio item the text belongs to. */
  onUserTranscriptDelta?(text: string, itemId?: string): void;
  onUserTranscriptDone?(text: string, itemId?: string): void;
  onAssistantTranscriptDelta?(text: string): void;
  onAssistantTranscriptDone?(text: string): void;
  onAudioChunk?(pcm: Buffer): void;
  onSpeechStarted?(): void;
  onSpeechStopped?(): void;
  /** The input audio buffer was committed (by server VAD or commitInput()). */
  onInputCommitted?(itemId?: string): void;
  /** Transcription of a committed input item failed. */
  onUserTranscriptFailed?(message: string, itemId?: string): void;
  /** A manual commit was rejected because the buffer was (nearly) empty. */
  onEmptyCommit?(): void;
  onResponseDone?(): void;
  onError?(message: string): void;
  onClosed?(code: number, reason: string): void;
}

export interface RealtimeConnectOptions {
  url: string;
  token: string;
  model: string;
  voice: string;
  instructions: string;
  outputModalities?: Array<"audio" | "text">;
  /** Let server VAD start a model response after each user turn. Default true. */
  autoRespond?: boolean;
  transcriptionModel?: string;
  sampleRate?: number;
  headers?: Record<string, string>;
  connectTimeoutMs?: number;
  handlers?: RealtimeHandlers;
  wsFactory?: RealtimeSocketFactory;
}

type WsLike = {
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: never) => void): void;
};

/** Default socket factory: prefer the `ws` package, fall back to Node's native WebSocket. */
export async function createRealtimeSocket(url: string, options: { headers: Record<string, string> }): Promise<RealtimeSocket> {
  const headers = options?.headers ?? {};
  try {
    const mod = await import("ws");
    const WS = ((mod as { default?: unknown }).default ?? mod) as new (
      url: string,
      options: { headers: Record<string, string> },
    ) => RealtimeSocket;
    return new WS(url, { headers });
  } catch {
    // Native WebSocket (Node >= 22): adapt event listeners to the .on() surface.
    const ws = new WebSocket(url, { headers } as { headers?: Record<string, string> }) as unknown as WsLike;
    return {
      send: (data) => ws.send(data),
      close: () => ws.close(),
      on: (event, callback) => {
        const cb = callback as (args: never) => void;
        if (event === "message") {
          ws.addEventListener("message", ((ev: { data: unknown }) => {
            const data = typeof ev.data === "string" ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString("utf8");
            cb(data as never);
          }) as never);
        } else if (event === "open") {
          ws.addEventListener("open", (() => cb(undefined)) as never);
        } else if (event === "error") {
          ws.addEventListener("error", (() => cb(new Error("WebSocket error") as never)) as never);
        } else if (event === "close") {
          ws.addEventListener("close", ((ev: { code: number; reason?: string }) => cb([ev.code, ev.reason ?? ""] as never)) as never);
        }
      },
    };
  }
}

function withModelQuery(url: string, model: string): string {
  try {
    const parsed = new URL(url);
    if (!parsed.searchParams.has("model")) parsed.searchParams.set("model", model);
    return parsed.toString();
  } catch {
    return url;
  }
}

/** A connected realtime voice session. */
export class RealtimeVoiceSession {
  closed = false;
  private lastError: string | undefined;
  private readonly socket: RealtimeSocket;
  private readonly handlers: RealtimeHandlers;

  constructor(socket: RealtimeSocket, handlers: RealtimeHandlers) {
    this.socket = socket;
    this.handlers = handlers;
  }

  /** Called by the connect wiring when the socket closes after a successful open. */
  markClosed(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.handlers.onClosed?.(code, reason);
  }

  /** Connect, authenticate, and configure the session. Rejects on handshake failure or timeout. */
  static connect(options: RealtimeConnectOptions): Promise<RealtimeVoiceSession> {
    const url = withModelQuery(options.url, options.model);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${options.token}`,
      ...(options.headers ?? {}),
    };
    const factory = options.wsFactory ?? createRealtimeSocket;
    const handlers = options.handlers ?? {};

    return new Promise((resolve, reject) => {
      let settled = false;
      let opened = false;
      let session: RealtimeVoiceSession | undefined;
      let socket: RealtimeSocket | undefined;

      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { socket?.close(); } catch { /* ignore */ }
        reject(error);
      };

      const timer = setTimeout(
        () => fail(new Error("Voice connection timed out. Check your network and provider token.")),
        options.connectTimeoutMs ?? 15000,
      );

      const attach = (s: RealtimeSocket) => {
        socket = s;
        s.on("open", () => {
          if (settled) return;
          settled = true;
          opened = true;
          clearTimeout(timer);
          session = new RealtimeVoiceSession(s, handlers);
          s.on("message", (data: unknown) => session?.dispatchMessage(data));
          session.sendSessionUpdate(options);
          resolve(session);
        });
        s.on("unexpected-response", (_request: unknown, response: { statusCode?: number; on(event: string, cb: (...args: never[]) => void): void }) => {
          let body = "";
          response.on("data", (chunk: unknown) => { body += String(chunk); });
          response.on("end", () => {
            const snippet = body.trim().slice(0, 200);
            fail(new Error(`Voice provider rejected the connection (HTTP ${response.statusCode ?? "?"})${snippet ? `: ${snippet}` : ""}. Check the provider token in pi-voice.json.`));
          });
          // Safety net: if the response body never ends, fail with the status alone.
          setTimeout(() => {
            if (!settled) fail(new Error(`Voice provider rejected the connection (HTTP ${response.statusCode ?? "?"}).`));
          }, 3000).unref?.();
        });
        s.on("error", (error: unknown) => {
          fail(new Error(`Voice connection error: ${error instanceof Error ? error.message : String(error)}`));
        });
        s.on("close", (code: unknown, reason: unknown) => {
          if (!opened) {
            fail(new Error(`Voice connection closed before opening (${String(code)}).`));
          } else {
            session?.markClosed(Number(code) || 1000, typeof reason === "string" ? reason : String(reason ?? ""));
          }
        });
      };

      try {
        const result = factory(url, { headers });
        if (result && typeof (result as Promise<RealtimeSocket>).then === "function") {
          (result as Promise<RealtimeSocket>).then(attach, (error: unknown) =>
            fail(new Error(`Voice connection error: ${error instanceof Error ? error.message : String(error)}`)));
        } else {
          attach(result as RealtimeSocket);
        }
      } catch (error) {
        fail(new Error(`Voice connection error: ${error instanceof Error ? error.message : String(error)}`));
      }
    });
  }

  sendSessionUpdate(options: RealtimeConnectOptions): void {
    // Verified against the live API: supported combinations include ["audio"]
    // and ["text"]; ["audio", "text"] is rejected.
    const modalities = options.outputModalities ?? ["audio"];
    const session: Record<string, unknown> = {
      type: "realtime",
      instructions: options.instructions,
      output_modalities: modalities,
      audio: {
        input: {
          format: { type: "audio/pcm", rate: options.sampleRate ?? 24000 },
          transcription: { model: options.transcriptionModel ?? "gpt-4o-transcribe" },
          turn_detection: { type: "server_vad", create_response: options.autoRespond ?? true },
        },
        output: { voice: options.voice || "marin" },
      },
    };
    this.send({ type: "session.update", session });
  }

  private send(message: Record<string, unknown>): void {
    if (this.closed) return;
    try {
      this.socket.send(JSON.stringify(message));
    } catch {
      // Socket died between check and send; the close handler reports it.
    }
  }

  /** Stream raw microphone PCM (s16le, mono, 24 kHz) to the session. */
  sendAudio(pcm: Buffer): void {
    if (pcm.length === 0) return;
    this.send({ type: "input_audio_buffer.append", audio: pcm.toString("base64") });
  }

  /**
   * Commit whatever audio is buffered so it gets transcribed now, without
   * waiting for server VAD to detect the end of speech.
   */
  commitInput(): void {
    this.send({ type: "input_audio_buffer.commit" });
  }

  /** Ask the model to speak the given text (used by /voice:read). */
  sayText(text: string): void {
    this.send({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
      },
    });
    this.send({ type: "response.create" });
  }

  getLastError(): string | undefined {
    return this.lastError;
  }

  isOpen(): boolean {
    return !this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.socket.close(); } catch { /* ignore */ }
  }

  /** Parse and dispatch one inbound WS message. */
  dispatchMessage(data: unknown): void {
    let message: Record<string, unknown>;
    const raw = typeof data === "string" ? data : Buffer.isBuffer(data) ? data.toString("utf8") : String((data as { toString?: () => string })?.toString?.() ?? "");
    try {
      message = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = typeof message.type === "string" ? message.type : "";
    const h = this.handlers;
    const itemId = typeof message.item_id === "string" ? message.item_id : undefined;
    switch (type) {
      case "conversation.item.input_audio_transcription.delta":
        if (typeof message.delta === "string") h.onUserTranscriptDelta?.(message.delta, itemId);
        break;
      case "conversation.item.input_audio_transcription.completed":
        if (typeof message.transcript === "string") h.onUserTranscriptDone?.(message.transcript, itemId);
        break;
      case "response.output_audio_transcript.delta":
        if (typeof message.delta === "string") h.onAssistantTranscriptDelta?.(message.delta);
        break;
      case "response.output_audio_transcript.done":
        if (typeof message.transcript === "string") h.onAssistantTranscriptDone?.(message.transcript);
        break;
      case "response.output_audio.delta": {
        const audio = typeof message.delta === "string" ? message.delta : "";
        if (audio) h.onAudioChunk?.(Buffer.from(audio, "base64"));
        break;
      }
      case "input_audio_buffer.speech_started":
        h.onSpeechStarted?.();
        break;
      case "input_audio_buffer.speech_stopped":
        h.onSpeechStopped?.();
        break;
      case "input_audio_buffer.committed":
        h.onInputCommitted?.(itemId);
        break;
      case "conversation.item.input_audio_transcription.failed": {
        const error = message.error as { message?: string } | undefined;
        h.onUserTranscriptFailed?.(error?.message ?? "Transcription failed", itemId);
        break;
      }
      case "response.done":
        h.onResponseDone?.();
        break;
      case "error": {
        const error = message.error as { message?: string } | undefined;
        const text = error?.message ?? (typeof message.message === "string" ? message.message : "Unknown voice error");
        const code = (error as { code?: string } | undefined)?.code;
        if (code === "input_audio_buffer_commit_empty" || /buffer too small/i.test(text)) {
          // Expected when a manual commit races server VAD or nothing was said.
          h.onEmptyCommit?.();
          break;
        }
        this.lastError = text;
        h.onError?.(text);
        break;
      }
      default:
        break;
    }
  }
}
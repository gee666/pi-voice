/**
 * pi-voice: voice input and read-aloud for pi.
 *
 * Commands:
 *   /voice:prompt: dictate; the cleaned-up text is pasted into the editor
 *   /voice:read:   read the last assistant message aloud
 *   /voice:stop:   finish dictation (like Enter) or stop reading (like Escape)
 */
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey } from "@earendil-works/pi-tui";
import { homedir } from "node:os";

import { loadConfig } from "./config.ts";
import { providerHasVoiceAuth } from "./auth.ts";
import { RealtimeVoiceSession } from "./realtime.ts";
import { AudioPlayer, MicRecorder } from "./audio.ts";
import { VoiceController } from "./voice-flow.ts";
import { lastAssistantText, type BranchEntryLike } from "./session-text.ts";

/** Classify raw terminal input as Enter/Escape (legacy and kitty-protocol encodings). */
export function classifyVoiceKey(data: string): "enter" | "escape" | undefined {
  try {
    if (isKeyRelease(data)) return undefined;
    if (matchesKey(data, "enter")) return "enter";
    if (matchesKey(data, "escape")) return "escape";
    return undefined;
  } catch {
    if (data === "\r") return "enter";
    if (data === "\x1b") return "escape";
    return undefined;
  }
}

function agentDirOrUndefined(): string | undefined {
  try {
    return getAgentDir();
  } catch {
    return undefined;
  }
}

export default function (pi: ExtensionAPI) {
  let controller: VoiceController | null = null;
  let keyUnsub: (() => void) | null = null;
  /** Set on session_shutdown: the captured ctx is stale from then on and must not be touched. */
  let shutDown = false;

  /** Run a UI call only while the session is alive, and never let it throw into voice code. */
  const safely = (fn: () => void): void => {
    if (shutDown) return;
    try { fn(); } catch { /* ui torn down or stale ctx */ }
  };

  const buildController = (ctx: ExtensionContext): VoiceController => {
    const loaded = loadConfig(ctx.cwd, homedir(), {
      configDirName: CONFIG_DIR_NAME,
      agentDir: agentDirOrUndefined(),
      projectTrusted: ctx.isProjectTrusted?.() ?? false,
    });
    for (const warning of loaded.warnings) {
      safely(() => ctx.ui.notify(`pi-voice: ${warning}`, "warning"));
    }

    return new VoiceController({
      config: loaded.config,
      registry: ctx.modelRegistry,
      ui: {
        notify: (message, level) => safely(() => ctx.ui.notify(message, level ?? "info")),
        setWidget: (lines) => safely(() => ctx.ui.setWidget("pi-voice", lines)),
        setStatus: (text) => safely(() => ctx.ui.setStatus("pi-voice", text)),
        paste: (text) => safely(() => {
          if (ctx.mode === "tui") {
            ctx.ui.pasteToEditor(text);
          } else {
            // Outside the TUI pasteToEditor replaces the client's whole draft and
            // the current draft cannot be read back, so show the text instead.
            ctx.ui.notify(`pi-voice dictation:\n${text}`, "info");
          }
        }),
      },
      connectSession: (options) => RealtimeVoiceSession.connect({ ...options, sampleRate: 24000 }),
      startRecorder: (options) => MicRecorder.start(options),
      startPlayer: (options) => AudioPlayer.start(options),
    });
  };

  const requireController = (ctx: ExtensionContext): VoiceController => {
    if (!controller) controller = buildController(ctx);
    return controller;
  };

  const busy = (ctx: ExtensionContext): boolean => {
    if (controller?.isActive) {
      safely(() => ctx.ui.notify("Voice is busy. Press Escape (or run /voice:stop) to stop it first.", "warning"));
      return true;
    }
    return false;
  };

  pi.registerCommand("voice:prompt", {
    description: "Dictate with your voice; the cleaned-up transcript is pasted into the input",
    handler: async (_args, ctx) => {
      if (shutDown || busy(ctx)) return;
      await requireController(ctx).startPrompt();
    },
  });

  pi.registerCommand("voice:read", {
    description: "Read the last assistant message aloud with the voice model",
    handler: async (_args, ctx) => {
      if (shutDown || busy(ctx)) return;
      const c = requireController(ctx);
      const entries = ctx.sessionManager.getBranch() as unknown as BranchEntryLike[];
      await c.startRead(lastAssistantText(entries) ?? "");
    },
  });

  pi.registerCommand("voice:stop", {
    description: "Finish dictation (like Enter) or stop reading aloud (like Escape)",
    handler: async (_args, ctx) => {
      if (shutDown) return;
      if (!controller?.stop()) safely(() => ctx.ui.notify("Voice is not active.", "info"));
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    shutDown = false;
    controller?.dispose();
    controller = buildController(ctx);
    const provider = controller.provider;

    // Warn early when the configured provider has no usable token.
    void (async () => {
      try {
        const ok = await providerHasVoiceAuth(ctx.modelRegistry, provider);
        if (!ok) {
          safely(() => ctx.ui.notify(
            `pi-voice: voice provider "${provider}" not found or its token is inactive. Set "provider" in pi-voice.json or log in to the provider.`,
            "warning",
          ));
        }
      } catch {
        // Non-fatal: the command path reports the real error when used.
      }
    })();

    if (ctx.mode === "tui" && !keyUnsub) {
      keyUnsub = ctx.ui.onTerminalInput((data: string) => {
        const c = controller;
        if (shutDown || !c?.isActive) return undefined;
        const key = classifyVoiceKey(data);
        if (key === "enter" && c.wantsEnter) {
          c.handleEnter();
          return { consume: true };
        }
        if (key === "escape") {
          c.handleEscape();
          return { consume: true };
        }
        return undefined;
      });
    }
  });

  pi.on("session_shutdown", async () => {
    controller?.dispose();
    controller = null;
    try { keyUnsub?.(); } catch { /* ignore */ }
    keyUnsub = null;
    shutDown = true;
  });
}

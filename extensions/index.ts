/**
 * pi-voice: voice input, read-aloud, and live conversation for pi.
 *
 * Commands:
 *   /voice:prompt — dictate; cleaned-up text is pasted into the editor
 *   /voice:read   — read the last assistant message aloud
 *   /voice:talk   — live voice conversation; summarized result pasted into the editor
 */
import { CONFIG_DIR_NAME, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";

import { loadConfig } from "./config.ts";
import { providerHasVoiceAuth } from "./auth.ts";
import { RealtimeVoiceSession } from "./realtime.ts";
import { AudioPlayer, MicRecorder } from "./audio.ts";
import { VoiceController, type VoiceFlowDeps } from "./voice-flow.ts";
import { lastAssistantText } from "./session-text.ts";

function extractAssistantText(message: unknown): string {
  const content = (message as { content?: unknown })?.content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: string; text: string } =>
      !!block && typeof block === "object" && (block as { type?: string }).type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

export default function (pi: ExtensionAPI) {
  let controller: VoiceController | null = null;
  let keyUnsub: (() => void) | null = null;

  const buildController = (ctx: {
    cwd: string;
    hasUI: boolean;
    isProjectTrusted?: () => boolean;
    modelRegistry: VoiceFlowDeps["registry"];
    ui: {
      notify(message: string, level?: string): void;
      setWidget(id: string, lines: string[] | undefined): void;
      setStatus(id: string, text: string | undefined): void;
      pasteToEditor(text: string): void;
    };
  }): VoiceController => {
    const loaded = loadConfig(ctx.cwd, homedir(), {
      configDirName: CONFIG_DIR_NAME,
      projectTrusted: ctx.isProjectTrusted?.() ?? false,
    });
    for (const warning of loaded.warnings) {
      ctx.ui.notify(`pi-voice: ${warning}`, "warning");
    }

    return new VoiceController({
      config: loaded.config,
      registry: ctx.modelRegistry,
      ui: {
        notify: (message, level) => ctx.ui.notify(message, level ?? "info"),
        setWidget: (lines) => ctx.ui.setWidget("pi-voice", lines),
        setStatus: (text) => ctx.ui.setStatus("pi-voice", text),
        paste: (text) => {
          if (ctx.hasUI) ctx.ui.pasteToEditor(text);
          else ctx.ui.notify(text, "info");
        },
      },
      connectSession: (options) => RealtimeVoiceSession.connect({ ...options, sampleRate: 24000 }),
      startRecorder: (options) => MicRecorder.start(options),
      startPlayer: (options) => AudioPlayer.start(options),
      extractText: extractAssistantText,
    });
  };

  const requireController = (ctx: Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1]): VoiceController => {
    if (!controller) controller = buildController(ctx);
    return controller;
  };

  const guardActive = (ctx: { ui: { notify(message: string, level?: string): void } }): boolean => {
    if (controller?.isActive) {
      ctx.ui.notify("Voice is already active — press Enter to stop it or Escape to cancel first.", "warning");
      return true;
    }
    return false;
  };

  pi.registerCommand("voice:prompt", {
    description: "Dictate with your voice; the cleaned-up transcript is pasted into the input",
    handler: async (_args, ctx) => {
      if (guardActive(ctx)) return;
      const c = requireController(ctx);
      await c.startPrompt();
    },
  });

  pi.registerCommand("voice:read", {
    description: "Read the last assistant message aloud with the voice model",
    handler: async (_args, ctx) => {
      if (guardActive(ctx)) return;
      const c = requireController(ctx);
      const text = lastAssistantText(ctx.sessionManager.getBranch() as never[]) ?? "";
      await c.startRead(text);
    },
  });

  pi.registerCommand("voice:talk", {
    description: "Have a live voice conversation; the summary is pasted into the input when you stop",
    handler: async (_args, ctx) => {
      if (guardActive(ctx)) return;
      const c = requireController(ctx);
      await c.startTalk();
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    controller = buildController(ctx);

    // Warn early when the configured provider has no usable token.
    void (async () => {
      try {
        const ok = await providerHasVoiceAuth(ctx.modelRegistry, controller?.provider ?? "openai-codex");
        if (!ok) {
          ctx.ui.notify(
            `pi-voice: voice provider not found or token inactive. Set "provider" in pi-voice.json or log in to the provider.`,
            "warning",
          );
        }
      } catch {
        // Non-fatal: the command path reports the real error when used.
      }
    })();

    if (ctx.mode === "tui" && !keyUnsub) {
      keyUnsub = ctx.ui.onTerminalInput((data: string) => {
        if (!controller?.isActive) return undefined;
        if (data === "\r" || data === "\n") {
          controller.handleEnter();
          return { consume: true };
        }
        if (data === "\x1b") {
          controller.handleEscape();
          return { consume: true };
        }
        return undefined;
      }) as (() => void) | null;
    }
  });

  pi.on("session_shutdown", async () => {
    controller?.dispose();
    controller = null;
    keyUnsub?.();
    keyUnsub = null;
  });
}
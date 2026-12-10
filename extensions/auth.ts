/**
 * Voice provider auth resolution and realtime endpoint URL derivation.
 */
import type { PiVoiceConfig } from "./config.ts";

/** Request auth for a provider (pi-ai `ModelAuth`). */
export interface VoiceModelAuth {
  apiKey?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
}

/** Minimal slice of the pi ModelRegistry the voice extension needs. */
export interface VoiceModelRegistry {
  /** Resolves to pi-ai `AuthResult`: the usable credentials live under `.auth`. */
  getProviderAuth(provider: string): Promise<{ auth?: VoiceModelAuth; source?: string } | undefined>;
  find(provider: string, modelId: string): unknown | undefined;
  complete(model: unknown, context: unknown): Promise<unknown>;
}

export interface VoiceAuthResolution {
  ok: boolean;
  token?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  error?: string;
}

function missingProviderMessage(provider: string): string {
  return `Voice provider not found: provider "${provider}" has no usable token. Log in to it (for example with /login) or set "provider" in pi-voice.json.`;
}

/**
 * Resolve a usable bearer token for the configured provider.
 * Works for OAuth (subscription) and API-key providers alike.
 */
export async function resolveVoiceAuth(
  registry: VoiceModelRegistry,
  provider: string,
): Promise<VoiceAuthResolution> {
  let auth: VoiceModelAuth | undefined;
  try {
    auth = (await registry.getProviderAuth(provider))?.auth;
  } catch (error) {
    return { ok: false, error: `Voice provider "${provider}" is not available: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!auth || typeof auth.apiKey !== "string" || auth.apiKey.trim() === "") {
    return { ok: false, error: missingProviderMessage(provider) };
  }
  return {
    ok: true,
    token: auth.apiKey,
    baseUrl: auth.baseUrl,
    headers: auth.headers,
  };
}

/** True when the provider has a usable token (for startup warnings). */
export async function providerHasVoiceAuth(registry: VoiceModelRegistry, provider: string): Promise<boolean> {
  const result = await resolveVoiceAuth(registry, provider);
  return result.ok;
}

function toWebSocketScheme(url: URL): void {
  if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol !== "wss:" && url.protocol !== "ws:") url.protocol = "wss:";
}

/**
 * Derive the realtime WebSocket URL.
 * - An explicit "realtime-url" config wins.
 * - Known OpenAI providers (openai, openai-codex) use the public realtime API.
 * - Anything else is derived from the provider's baseUrl (http(s) -> ws(s),
 *   /v1 ensured, /realtime appended).
 */
export function deriveRealtimeUrl(provider: string, auth: { baseUrl?: string }, config: Pick<PiVoiceConfig, "realtimeUrl">, model: string): string {
  let base: string;
  const configured = config.realtimeUrl?.trim();
  if (configured) {
    base = configured;
  } else if (provider === "openai" || provider === "openai-codex") {
    base = "https://api.openai.com/v1/realtime";
  } else if (auth.baseUrl) {
    try {
      const url = new URL(auth.baseUrl);
      toWebSocketScheme(url);
      let path = url.pathname.replace(/\/+$/, "");
      if (!path.endsWith("/realtime") && !path.endsWith("/live")) {
        if (!/\/v\d+$/.test(path)) path = `${path}/v1`;
        path = `${path}/realtime`;
      }
      url.pathname = path;
      base = url.toString();
    } catch {
      base = "https://api.openai.com/v1/realtime";
    }
  } else {
    base = "https://api.openai.com/v1/realtime";
  }

  const url = new URL(base.replace(/^http:/, "ws:").replace(/^https:/, "wss:"));
  if (!url.searchParams.has("model")) url.searchParams.set("model", model);
  return url.toString();
}
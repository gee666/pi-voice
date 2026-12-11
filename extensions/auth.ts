/**
 * Voice provider auth resolution and realtime endpoint URL derivation.
 */
import type { Api, AssistantMessage, AuthResult, Context, Model } from "@earendil-works/pi-ai";
import type { PiVoiceConfig } from "./config.ts";

/** Slice of the pi ModelRegistry the voice extension needs (real pi types). */
export interface VoiceModelRegistry {
  /** Resolves to pi-ai `AuthResult`: the usable credentials live under `.auth`. */
  getProviderAuth(provider: string): Promise<AuthResult | undefined>;
  getProvider?(provider: string): { baseUrl?: string } | undefined;
  find(provider: string, modelId: string): Model<Api> | undefined;
  /** Never rejects for model failures: errors come back as `stopReason: "error"`. */
  complete(model: Model<Api>, context: Context, options?: { signal?: AbortSignal }): Promise<AssistantMessage>;
}

export interface VoiceAuthResolution {
  ok: boolean;
  token?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  error?: string;
}

/** Providers whose tokens are valid for the public OpenAI realtime API. */
export const OPENAI_REALTIME_PROVIDERS = new Set(["openai", "openai-codex"]);
const OPENAI_REALTIME_URL = "wss://api.openai.com/v1/realtime";

function missingProviderMessage(provider: string): string {
  return `Voice provider not found: provider "${provider}" has no usable token. Log in to it (for example with /login) or set "provider" in pi-voice.json.`;
}

/** Drop `null` entries (pi uses them to remove a header) so the rest can be sent as-is. */
function sanitizeHeaders(headers: Record<string, string | null> | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value === "string") result[name] = value;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Resolve a usable bearer token for the configured provider.
 * Works for OAuth (subscription) and API-key providers alike.
 */
export async function resolveVoiceAuth(
  registry: Pick<VoiceModelRegistry, "getProviderAuth" | "getProvider">,
  provider: string,
): Promise<VoiceAuthResolution> {
  let auth: AuthResult["auth"] | undefined;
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
    baseUrl: auth.baseUrl ?? registry.getProvider?.(provider)?.baseUrl,
    headers: sanitizeHeaders(auth.headers),
  };
}

/** True when the provider has a usable token (for startup warnings). */
export async function providerHasVoiceAuth(
  registry: Pick<VoiceModelRegistry, "getProviderAuth">,
  provider: string,
): Promise<boolean> {
  const result = await resolveVoiceAuth(registry, provider);
  return result.ok;
}

function withModel(base: string, model: string): string | undefined {
  try {
    const url = new URL(base.replace(/^http:/, "ws:").replace(/^https:/, "wss:"));
    if (url.protocol !== "ws:" && url.protocol !== "wss:") return undefined;
    if (!url.searchParams.has("model")) url.searchParams.set("model", model);
    return url.toString();
  } catch {
    return undefined;
  }
}

/**
 * Derive the realtime WebSocket URL, or undefined when there is no safe one.
 * - An explicit "realtime-url" config wins.
 * - openai / openai-codex use the public OpenAI realtime API.
 * - Any other provider is derived from its own baseUrl (http(s) -> ws(s),
 *   /v1 ensured, /realtime appended). Its token is never sent to OpenAI.
 */
export function deriveRealtimeUrl(
  provider: string,
  auth: { baseUrl?: string },
  config: Pick<PiVoiceConfig, "realtimeUrl">,
  model: string,
): string | undefined {
  const configured = config.realtimeUrl?.trim();
  if (configured) return withModel(configured, model);
  if (OPENAI_REALTIME_PROVIDERS.has(provider)) return withModel(OPENAI_REALTIME_URL, model);
  if (!auth.baseUrl) return undefined;
  try {
    const url = new URL(auth.baseUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:" && url.protocol !== "wss:" && url.protocol !== "ws:") {
      return undefined;
    }
    let path = url.pathname.replace(/\/+$/, "");
    if (!path.endsWith("/realtime") && !path.endsWith("/live")) {
      if (!/\/v\d+$/.test(path)) path = `${path}/v1`;
      path = `${path}/realtime`;
    }
    url.pathname = path;
    return withModel(url.toString(), model);
  } catch {
    return undefined;
  }
}

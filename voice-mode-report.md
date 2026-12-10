# ChatGPT Desktop App — Voice Mode Reverse-Engineering Report

Date: 2026-12-09 · Verified live on this machine against a ChatGPT **Plus** subscription.

## TL;DR

The ChatGPT Windows app (MSIX package `OpenAI.Codex_26.1201.5006.0`, Electron shell) does **not** talk to
voice servers directly. It spawns a local backend process — `codex.exe` ("Codex app-server", currently
`codex-cli 0.174.0-alpha.17`) — and drives voice over a **local JSON-RPC API** (`thread/realtime/*` methods).
The app-server handles auth (your ChatGPT OAuth tokens in `~/.codex/auth.json`), token refresh, and the
actual connection to OpenAI's realtime backend.

**You can reuse this from any application on this machine without API pricing.** Verified working:
text-in → voice-model-out session established and answered under the subscription, zero API keys used.

## Architecture (as discovered)

```
Your app  ──JSON-RPC (stdio or ws://)──▶  codex app-server (codex.exe)
                                              │  Authorization: Bearer <ChatGPT access token>
                                              │  POST {chatgpt_base}/backend-api/codex/realtime/calls
                                              ▼
                                   OpenAI realtime backend ("AVAS", quicksilver)
                                              │  WebRTC (audio + "realtime events" data channel)
                                              ▼
                                   SDP answer / transcripts / audio streamed back
```

Key locations:

| What | Where |
|---|---|
| App install | `C:\Program Files\WindowsApps\OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0\app` |
| Backend binary | `...\app\resources\codex.exe` (also mirrored to `%LOCALAPPDATA%\OpenAI\Codex\bin\`) |
| Subscription auth | `C:\Users\user\.codex\auth.json` (`auth_mode: "chatgpt"`, access/refresh/id tokens) |
| Electron shell code | `...\app\resources\app.asar` → `.vite/build/app-server-host.js` |
| Renderer audio code | `...\app\resources\webview.asar` → AudioWorklets (mic capture/playback) |
| Native audio helper | `codex-resources/voice/bin/codex-voice-host.exe` (gstreamer-based, downloaded per `manifest.json`) |

## The realtime protocol (verified by live testing)

Run the backend yourself and speak JSON-RPC to it:

```
codex.exe app-server --listen ws://127.0.0.1:39872     # or default stdio://
```

### Request flow

1. `initialize` — `{ clientInfo: {name, title, version}, capabilities: { experimentalApi: true } }`
2. `thread/start` — `{ ephemeral: true }` → returns `thread.id`
3. Build a WebRTC offer in your app: `RTCPeerConnection` with an **audio transceiver (sendrecv)** and a
   **data channel** (label `events`), `createOffer()`, `setLocalDescription()`.
4. `thread/realtime/start`:
   ```json
   {
     "threadId": "<from step 2>",
     "transport": { "type": "webrtc", "sdp": "<your offer SDP>" },
     "voice": "marin",              // alloy, ash, ballad, coral, marin, ... (listVoices)
     "outputModality": "audio",     // or "text"
     "version": "v3"                // REQUIRED — v1 fails with "AVAS requires OpenAI-Alpha: quicksilver=v2"
   }
   ```
5. Server notifications arrive:
   - `thread/realtime/started` `{ version, realtimeSessionId }`
   - `thread/realtime/sdp` `{ sdp }` → feed into `pc.setRemoteDescription({type:'answer', sdp})`
6. ICE/DTLS connects automatically (answer is `ice-lite`, no trickle needed). Data channel opens; the
   backend sends realtime events on it: `session.started` (session id + `expires_at` ≈ 2 h),
   `output_transcript.added`, `turn.created`, `turn.done`, `session.usage.updated`, ...
7. Input: `thread/realtime/appendText` `{ threadId, text, role? }` (or `appendAudio` / `appendSpeech`
   for mic PCM), output comes back as transcript deltas + audio.
8. End with `thread/realtime/stop` — **always stop**, the session keeps billing subscription
   "audio duration" until it expires (~2 h) or is stopped.

Other useful methods: `thread/realtime/listVoices` (returned v1/v2/v3 voice lists + defaults),
`thread/realtime/list`.

### Gotchas discovered

- **Auth modes differ by transport.** The `websocket` transport hard-requires an API key
  ("realtime conversation requires API key auth"). The `webrtc` transport accepts **ChatGPT subscription
  auth** — that's the one the desktop app uses (hence the `thread/realtime/sdp` notification).
- **Version matters.** Default for WebRTC is v1, which the backend rejects; pass `version: "v3"`
  (maps to the `quicksilver=v2` alpha header / "Frameless Bidi" protocol).
- **The WS listener rejects browser `Origin` headers** (403 unless the Origin header is absent —
  native clients are fine; browsers always send one). Fixes: talk stdio from a native process, or put a
  tiny local WS relay in between (see `voice_probe/relay.js`).
- **Usage counts against your subscription**: `session.usage.updated` reports `audio_duration_ms` from
  session start; the session stays active (and accruing) until stopped or expired.
- Voice voices/defaults come from the account; current live list included
  v3: juniper, maple, spruce, ember, vale, breeze, arbor, sol, cove, marin, aube, bubbie, haetsal,
  hanul, himari, Lehrer, miko, neer, porto, rindo, rio, rivage, selva, sonna, tinta, viola.
- The endpoint the app-server hits is `POST https://chatgpt.com/backend-api/codex/realtime/calls`
  (body `{ sdp, session }`, `openai-alpha` header, Bearer = ChatGPT access token). Hitting that directly
  is possible but you'd have to reimplement token refresh + SDP/session handling — going through the
  app-server is far more robust.

## How to integrate from your own apps

**Option A — native apps (recommended):** spawn `codex.exe app-server` (stdio or `--listen ws://`),
speak the JSON-RPC above. Auth/token-refresh/transcript persistence all handled for you. The binary
ships with the ChatGPT app; `codex.exe app-server proxy` can even attach to the already-running desktop
app-server control socket.

**Option B — web/Electron apps:** same, but bridge the Origin restriction with a small local relay
(`voice_probe/relay.js`), or run the JSON-RPC in the Node/Electron main process (no Origin header there)
and only use the browser for mic/speaker + RTCPeerConnection.

Working minimal example: `voice_probe/client_example.js` (Node) + `voice_probe/relay.js`.

## Reproduction notes

- Verified via: probe scripts (`voice_probe/probe_node_text_input.js`), a browser-tab RTCPeerConnection test, and reading
  the open-source `openai/codex` repo (`codex-rs/core/src/realtime_conversation.rs`,
  `codex-rs/codex-api/src/endpoint/realtime_call.rs`, `app-server-protocol/src/protocol/v2/realtime.rs`).
- Live proof: session `rtc_u24_EtKzkp3oMfpx8dRvw0TnnUJxO7oH7aC7` created under plan `plus`,
  `appendText` → model replied " Hello!" (`output_transcript.added`), then stopped cleanly.
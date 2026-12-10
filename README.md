# oira666_pi-voice

Voice commands for [pi](https://github.com/earendil-works/pi): dictation, read-aloud,
and live conversation — powered by the OpenAI realtime voice API using your existing
pi subscription tokens (no extra API keys needed).

## Commands

| Command | What it does |
|---|---|
| `/voice:prompt` | Listen to your voice, transcribe it, clean it up with the summary model (paragraphs, lists, no filler), and paste the result into the pi input. |
| `/voice:read` | Read the last assistant message aloud with the voice model. |
| `/voice:talk` | Live back-and-forth voice conversation. When you stop, the whole conversation is summarized with the summary model and pasted into the pi input. |

While listening, a widget above the editor shows the state and reminds you to
**press Enter to stop**. Listening **always** stops automatically after a period of
silence (`max-wait`, default 30 s) so a session can never linger. Press **Escape**
to cancel without formatting.

## Install

```bash
pi install npm:oira666_pi-voice
# or from a local checkout
pi install /path/to/pi-voice
# or just try it once
pi -e npm:oira666_pi-voice
```

Audio runs through `ffmpeg` (installed on PATH). Capture/playback tries
**pulse** first, then **alsa** — on WSL/WSLg this routes to your Windows audio
via the WSLg PulseAudio socket automatically.

## Configuration

Optional `pi-voice.json`, read from the first location that exists:

1. `<project>/pi-voice.json`
2. `<project>/.pi/pi-voice.json`
3. `~/.pi/agent/pi-voice.json`
4. `~/.pi/pi-voice.json`

Project-local files are only honored for trusted projects.

```json
{
  "provider": "openai-dmitry",
  "max-wait": 30,
  "summary-model": "gpt-6-luna"
}
```

| Key | Default | Meaning |
|---|---|---|
| `provider` | `openai-codex` | Pi provider whose token authenticates voice **and** formatting. Any provider pi knows about works (`openai`, `openai-codex`, or your custom ones). |
| `max-wait` | `30` | Max seconds of silence before listening always stops. |
| `summary-model` | `gpt-6-luna` | Model used to format dictation / summarize conversations (from the same provider). |
| `voice-model` | `gpt-realtime-2` | Realtime voice model. |
| `voice` | `marin` | Output voice (`alloy`, `ash`, `ballad`, `coral`, `echo`, `sage`, `shimmer`, `verse`, `marin`, `cedar`). |
| `transcription-model` | `gpt-4o-transcribe` | Input transcription model. |
| `mic-device` / `speaker-device` | `default` | ffmpeg audio device names. |
| `audio-backend` | auto | Force `pulse` or `alsa`. |
| `realtime-url` | derived | Override the realtime WebSocket URL. |

Kebab-case and camelCase keys both work (`max-wait` / `maxWait`).

If the configured provider has no usable token, pi-voice warns
*"Voice provider not found"* at startup and when a voice command runs.

## How it works

- Voice sessions use the OpenAI realtime WebSocket API
  (`wss://api.openai.com/v1/realtime`, protocol v1) with the bearer token pi
  already stores for the provider — verified working with both `openai` and
  `openai-codex` ChatGPT subscription tokens. Audio is 16-bit PCM mono 24 kHz.
- The token is resolved through pi's model registry at session time, so pi's
  automatic OAuth refresh keeps voice working with long-lived subscriptions.
- Formatting/summarization calls go through the same provider with
  `summary-model` via pi's model registry.

## Development

```bash
npm install
npm test        # unit tests (node --test)
PI_VOICE_SMOKE=*** npm run smoke   # live round-trip against the real API
```
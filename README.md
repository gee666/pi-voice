# oira666_pi-voice

Voice commands for [pi](https://github.com/earendil-works/pi): dictation and read-aloud,
powered by the OpenAI realtime voice API. They use the token pi already stores for your
provider, so you don't need a separate API key.

## Commands

| Command | What it does |
|---|---|
| `/voice:prompt` | Listens to your voice and transcribes it. The formatting model cleans it up (punctuation, paragraphs, lists, no filler) and the result is pasted into the pi input. |
| `/voice:read` | Reads the last assistant message aloud with the voice model. |
| `/voice:stop` | Finishes dictation (same as Enter) or stops read-aloud (same as Escape). It works in every mode, including RPC. |

While you dictate, a widget above the editor shows the current state:

- **Enter** stops listening. The last words are transcribed, then formatted and pasted.
- **Escape** cancels at any point: while connecting, listening, transcribing, or formatting. Nothing is pasted.
- Listening also stops on its own after `max-wait` seconds (default 30) of silence. It
  never stops while you are talking, however long you speak without a pause.
- If the voice connection drops, pi-voice tells you and formats what it captured so far.
- Formatting shows "✨ Formatting…". You can't start another voice command until it finishes or you cancel it.

While reading aloud, **Escape** (or `/voice:stop`) stops playback. Enter is left alone,
so you can keep typing and submit your next prompt.

Enter and Escape work in terminals that use the kitty keyboard protocol too. Outside
the interactive TUI (RPC/print modes) the keys aren't available: use `/voice:stop`.
There, the dictated text is shown as a notification instead of being pasted. RPC
clients can't report their current draft, and pasting would replace it.

## Install

```bash
pi install npm:oira666_pi-voice
# or from a local checkout
pi install /path/to/pi-voice
# or just try it once
pi -e npm:oira666_pi-voice
```

Audio runs through `ffmpeg`, which must be on your PATH. pi-voice says so if it can't find it.
Capture and playback try **pulse** first, then **alsa**. On WSL/WSLg this reaches your
Windows audio through the WSLg PulseAudio socket.

## Configuration

`pi-voice.json` is optional. pi-voice reads the first of these locations that exists and is valid JSON:

1. `<project>/pi-voice.json`
2. `<project>/.pi/pi-voice.json`
3. `<pi agent dir>/pi-voice.json`: `~/.pi/agent/` by default, or the directory set with
   `--agent-dir` / `PI_CODING_AGENT_DIR`
4. `~/.pi/pi-voice.json`

pi-voice only reads the project-local files (1 and 2) for trusted projects. A file that isn't valid
JSON is skipped with a warning, and the next location is tried.

```json
{
  "provider": "openai-dmitry",
  "max-wait": 30,
  "summary-model": "gpt-6-luna"
}
```

| Key | Default | Meaning |
|---|---|---|
| `provider` | `openai-codex` | Pi provider whose token authenticates voice **and** formatting. See "Providers" below. |
| `max-wait` | `30` | Seconds without speech activity before dictation stops on its own. |
| `summary-model` | `gpt-6-luna` | Model (on the same provider) that cleans up the dictated text. |
| `voice-model` | `gpt-realtime-2` | Realtime voice model. |
| `voice` | `marin` | Output voice (`alloy`, `ash`, `ballad`, `coral`, `echo`, `sage`, `shimmer`, `verse`, `marin`, `cedar`). |
| `transcription-model` | `gpt-4o-transcribe` | Input transcription model. |
| `mic-device` / `speaker-device` | `default` | ffmpeg audio device names. |
| `audio-backend` | auto | Force `pulse` or `alsa`. |
| `realtime-url` | derived | Override the realtime WebSocket URL. |

Kebab-case and camelCase keys both work (`max-wait` / `maxWait`). pi-voice reads the config
when a session starts, so run `/reload` after editing it.

### Providers

- `openai` and `openai-codex` connect to `wss://api.openai.com/v1/realtime`.
- Any other provider connects to its own base URL (`https://host/v1` becomes
  `wss://host/v1/realtime`), with the provider's own headers. If the provider has no base
  URL, set `realtime-url`. pi-voice never sends another provider's token to OpenAI.
  The endpoint must speak the OpenAI realtime protocol.

pi-voice only resolves credentials when a voice command needs to connect. If the
configured provider has no usable token, it warns *"Voice provider not found"*.

## How it works

- Voice sessions use the OpenAI realtime WebSocket API (GA protocol) with the bearer token
  pi already stores for the provider. This has been tested with both `openai` and
  `openai-codex` ChatGPT subscription tokens. Audio is 16-bit PCM mono 24 kHz.
- Dictation sessions only transcribe. The voice model never answers what you say.
- pi resolves the token through its model registry each time a voice command connects, so its automatic
  OAuth refresh keeps voice working with long-lived subscriptions.
- Formatting goes through pi's model registry with `summary-model` on the same provider. If
  that model is missing, fails, or returns a truncated answer, pi-voice pastes the raw
  transcript instead and shows why.

## Development

```bash
npm install
npm test        # unit tests (node --test)
PI_VOICE_SMOKE=1 npm run smoke   # live round-trip against the real API
```

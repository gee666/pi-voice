## Summary

- `/voice:prompt` turns speech into an editable draft, not an agent turn. Cleanup preserves meaningful details; failed cleanup returns the raw transcript.
- `/voice:read` speaks the latest non-empty assistant reply on the current branch. `/voice:stop` works without terminal input.
- Uses public Pi command, lifecycle, UI, session, and model registry APIs. No internal Pi APIs.
- Main weak points: Pi auth and mode contracts, the Realtime protocol, and ffmpeg device/process behavior.

## Intent

Dictation is transcription-only. Finishing drains the mic and waits for trailing transcription; committed segments stay in speaking order even when final text arrives out of order. Cleanup removes filler and formats the draft, without summarizing or answering. Escape cancels without pasting. In RPC the draft is notified rather than replacing the client's editor text.

Read-aloud sends only the latest assistant text on the current branch to the voice provider, not a new prompt to the agent. Enter remains available for normal editing/submission while audio plays. Live conversation (`/voice:talk`) was deliberately removed.

## Pi integration (public APIs)

- `registerCommand`, `session_start` and `session_shutdown`: command routing, per-session config, and cleanup.
- `ctx.mode`, `ctx.ui.onTerminalInput`, `setWidget`, `setStatus`, `notify`, and `pasteToEditor`: mode-specific controls and output. `@earendil-works/pi-tui` parses legacy and kitty key events.
- `ctx.sessionManager.getBranch()`: select the latest non-empty assistant text from the active branch.
- `ctx.modelRegistry.getProviderAuth()` resolves credentials only when opening a voice connection, so a Pi startup or session replacement doesn't trigger a voice OAuth refresh. If auth has no base URL, `getProvider()` supplies the configured provider URL. `find()` and `complete()` run the separate cleanup model on the same provider.
- `ctx.cwd`, `ctx.isProjectTrusted()`, `CONFIG_DIR_NAME`, and `getAgentDir()` govern config search. Untrusted projects cannot redirect voice credentials through local config.

## Internal Pi APIs

None. Runtime imports use public package exports; the extension does not read Pi's credential files or access private Pi state.

## Weak points

- Realtime event names, commit timing, PCM framing, and provider-specific auth metadata can change independently of Pi. Custom voice endpoints must speak the OpenAI Realtime protocol; set `realtime-url` when the provider has no suitable base URL.
- Cleanup fidelity is model-dependent. Empty, truncated, and failed responses fall back to raw text, but a successful response can still omit details.
- Actual mic/speaker behavior depends on ffmpeg, PulseAudio/ALSA, and device permissions. Cancellation and session shutdown must release audio, socket, and model work without touching stale UI.

## Tests

- `npm test`: unit coverage for config/trust, auth, wire messages, process cleanup, transcript assembly, cancellation, and UI routing.
- `test/voice.integration.mjs`: registered commands, real localhost WebSocket, scripted ffmpeg, and a fake Pi UI/registry. Protects committed order, partial and trailing speech, TUI draft paste without submission, and raw fallback via an RPC notification without replacing the draft.
- `test/voice.e2e.mjs`: starts installed Pi (`EVERGREEN_PI_BIN`, or `pi` on PATH) and makes live turns with `EVERGREEN_E2E_MODEL`. Checks `/voice:read` speaks the exact latest reply, uses the configured custom provider's auth/endpoint, drains PCM, and starts no additional agent turn.
- Run all three layers with `npm run test:evergreen`. Neither automated voice scenario needs physical audio devices or a live Realtime account; `test/smoke-real.mjs` is a separate opt-in live Realtime probe.

## Relevant changelog topics

- Pi extension loading, command dispatch, session lifecycle, and active branch/message shapes.
- Model registry auth result shape, custom provider configuration, and completion stop reasons.
- Terminal key decoding, paste semantics, RPC UI behavior, agent directories, and project trust.

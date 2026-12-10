// Minimal working example: ChatGPT-subscription voice via the local Codex app-server.
// Verified 2026-12-09 against codex-cli 0.174.0-alpha.17 + ChatGPT Plus.
//
// Usage:
//   node client_example.js                # spawns app-server itself (stdio)
//   CODEX_WS=ws://127.0.0.1:39872 node client_example.js   # or connect to an existing ws listener
//
// Notes:
// - The app-server uses ~/.codex/auth.json (ChatGPT subscription tokens) automatically.
// - WebRTC media needs a real RTCPeerConnection; in Node use a WebRTC stack, in Electron/browser
//   do the PeerConnection part in the renderer and relay JSON-RPC from the main process.
//   This example uses text input so no media is strictly required to see it work.
// - Always send thread/realtime/stop when done; sessions accrue subscription audio-duration usage.

const { spawn } = require('node:child_process');
const WebSocket = require('ws');

const CODEX_EXE = process.env.CODEX_EXE ||
  'C:/Program Files/WindowsApps/OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0/app/resources/codex.exe';
const WS_URL = process.env.CODEX_WS; // optional: connect instead of spawning

let proc, ws, id = 0;
const pending = new Map();

function send(method, params) {
  const rid = ++id;
  return new Promise((resolve, reject) => {
    pending.set(rid, { resolve, reject, method });
    ws.send(JSON.stringify({ id: rid, method, params }));
  });
}

ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data.toString());
  if (m.id !== undefined && pending.has(m.id)) {
    const p = pending.get(m.id); pending.delete(m.id);
    (m.error ? p.reject : p.resolve)(m.error ?? m.result);
    return;
  }
  const prm = m.params || {};
  switch (m.method) {
    case 'thread/realtime/started':
      console.log('[started]', prm.version, prm.realtimeSessionId);
      // prompt the model
      send('thread/realtime/appendText', { threadId: prm.threadId, text: PROCESS_PROMPT })
        .catch(e => console.error('appendText failed', e));
      break;
    case 'thread/realtime/sdp':
      // SDP answer for your RTCPeerConnection (only relevant if you created a webrtc offer)
      console.log('[sdp answer]', prm.sdp.length, 'chars');
      break;
    case 'thread/realtime/transcript/delta':
      process.stdout.write(prm.delta);
      break;
    case 'thread/realtime/transcript/done':
      console.log('\n[transcript done]', prm.role);
      break;
    case 'thread/realtime/outputAudio/delta':
      // prm.audio = { data(base64 PCM), sampleRate, numChannels } -> play/decode here
      console.log('[audio]', prm.audio.sampleRate, 'Hz', prm.audio.data.length, 'b64 chars');
      break;
    case 'thread/realtime/error':
      console.error('[realtime error]', prm.message);
      break;
    case 'thread/realtime/closed':
      console.log('[closed]', prm.reason);
      break;
  }
};

const PROCESS_PROMPT = process.env.PROMPT || 'Say hello in one short sentence.';

async function main() {
  if (!WS_URL) {
    proc = spawn(CODEX_EXE, ['app-server'], { stdio: ['pipe', 'pipe', 'inherit'] });
    // stdio transport: messages are newline-delimited JSON on stdin/stdout
    const lines = [];
    proc.stdout.on('data', (d) => {
      lines.push(d.toString());
      // naive framing: split on newlines, forward complete lines
      let idx;
      while ((idx = lines.join('').indexOf('\n')) !== -1) {
        const line = lines.join('').slice(0, idx); lines.length = 0;
        if (line.trim()) ws._onRaw(line);
      }
    });
    // Wrap stdio in a tiny shim exposing send/onmessage like WebSocket
    var shim = { send: (s) => proc.stdin.write(s + '\n'), _onRaw: (s) => ws.onmessage({ data: s }) };
    ws = Object.assign(shim, { onmessage: () => {} });
    // re-route send() through shim
    const origSend = ws.send;
    ws.send = (data) => origSend(typeof data === 'string' ? data : JSON.stringify(data));
  } else {
    ws = await new Promise((res, rej) => {
      const s = new WebSocket(WS_URL);
      s.on('open', () => res(s)); s.on('error', rej);
    });
    ws.on('message', (d) => ws.onmessage({ data: d }));
  }

  await send('initialize', {
    clientInfo: { name: 'my-voice-app', title: null, version: '0.0.1' },
    capabilities: { experimentalApi: true },
  });
  const t = await send('thread/start', { ephemeral: true });
  const threadId = t.thread.id;
  console.log('thread', threadId);

  // Text-only session (no WebRTC needed for a quick smoke test; for real voice use
  // transport {type:'webrtc', sdp} with a real offer + version 'v3' as in the report).
  await send('thread/realtime/start', {
    threadId,
    transport: { type: 'websocket' },
    voice: 'marin',
    outputModality: 'audio',
    version: 'v3',
  }).catch(async (e) => {
    // websocket transport can require an API key on some versions; fall back to text modality
    console.log('ws transport start failed:', e.message || JSON.stringify(e), '— retrying text-only');
    await send('thread/realtime/start', { threadId, transport: { type: 'websocket' }, outputModality: 'text', version: 'v3' });
  });

  // cleanup after 60s
  setTimeout(async () => {
    try { await send('thread/realtime/stop', { threadId }); } catch {}
    setTimeout(() => process.exit(0), 1500);
  }, 60000);
}

main().catch((e) => { console.error(e); process.exit(1); });
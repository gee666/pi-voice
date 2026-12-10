// Tiny WS relay: browser/Electron-renderer clients always send an Origin header,
// which the codex app-server WS listener rejects (403). This relay forwards
// JSON-RPC both ways and connects upstream without an Origin header.
// Usage: node relay.js  [listenPort=39873] [upstreamUrl=ws://127.0.0.1:39872/]
const WebSocket = require('ws');
const LISTEN = Number(process.argv[2] || 39873);
const UPSTREAM = process.argv[3] || 'ws://127.0.0.1:39872/';
const relay = new WebSocket.Server({ port: LISTEN });
relay.on('connection', (bws) => {
  const cws = new WebSocket(UPSTREAM);
  const buffer = [];
  cws.on('open', () => { buffer.forEach((d) => cws.send(d)); buffer.length = 0; });
  cws.on('message', (d) => { if (bws.readyState === 1) bws.send(d.toString()); });
  bws.on('message', (d) => { if (cws.readyState === 1) cws.send(d.toString()); else buffer.push(d.toString()); });
  const close = () => { try { cws.close(); bws.close(); } catch {} };
  bws.on('close', close); cws.on('close', close); cws.on('error', close); bws.on('error', close);
});
console.log(`relay listening on ${LISTEN} -> ${UPSTREAM}`);
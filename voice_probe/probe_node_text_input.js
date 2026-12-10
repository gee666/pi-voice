const PORT = 39872;
const ws = new WebSocket(`ws://127.0.0.1:${PORT}/`);
let id = 0;
const pending = new Map();
let started = false;
const audio = [];
let transcripts = { user: '', assistant: '' };
function send(method, params) {
  const rid = ++id;
  return new Promise((resolve) => {
    pending.set(rid, { resolve, method });
    ws.send(JSON.stringify({ id: rid, method, params }));
    setTimeout(() => { if (pending.has(rid)) { pending.delete(rid); console.log(`[timeout] ${method}`); } }, 45000);
  });
}
const SDP_OFFER = [
  'v=0',
  'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'a=msid-semantic: WMS codexvoice',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111 63',
  'c=IN IP4 0.0.0.0',
  'a=rtcp:9 IN IP4 0.0.0.0',
  'a=ice-ufrag:7HjK',
  'a=ice-pwd:6b+rIn5XKp6o1aQe9tSvCzXq',
  'a=fingerprint:sha-256 DA:BD:5F:DE:CE:2E:67:6A:0E:20:85:90:7B:AA:1C:9E:0F:5C:33:42:AB:71:2C:DE:F0:12:98:AC:44:6B:12:E1',
  'a=setup:actpass',
  'a=mid:0',
  'a=sendrecv',
  'a=rtcp-mux',
  'a=rtpmap:111 opus/48000/2',
  'a=rtcp-fb:111 transport-cc',
  'a=fmtp:111 minptime=10;useinbandfec=1',
  'a=rtpmap:63 red/48000/2',
  'a=fmtp:63 111/111',
  'a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level',
  'a=extmap:2 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01',
].join('\r\n') + '\r\n';

ws.onmessage = async (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id !== undefined && pending.has(m.id)) {
    const p = pending.get(m.id); pending.delete(m.id);
    console.log(`[resp] ${p.method}:`, JSON.stringify(m.result ?? m.error).slice(0, 300));
    p.resolve(m);
    return;
  }
  const p = m.params ?? {};
  switch (m.method) {
    case 'thread/realtime/started':
      console.log('[started]', p.version, p.realtimeSessionId);
      started = true;
      await send('thread/realtime/appendText', { threadId: p.threadId, text: 'Say hello in one short sentence.' });
      // seal input so the model responds
      await send('thread/realtime/sealInput', { threadId: p.threadId }).catch(() => {});
      break;
    case 'thread/realtime/transcript/delta':
      transcripts[p.role === 'user' ? 'user' : 'assistant'] += p.delta;
      break;
    case 'thread/realtime/transcript/done':
      console.log('[transcript done]', p.role, JSON.stringify(p).slice(0, 200));
      break;
    case 'thread/realtime/outputAudio/delta': {
      const a = p.audio || {};
      if (a.data) audio.push(Buffer.from(a.data, 'base64'));
      if (audio.length === 1) console.log('[audio first chunk]', a.sampleRate, 'Hz', a.numChannels, 'ch');
      break;
    }
    case 'thread/realtime/itemAdded':
      console.log('[itemAdded]', JSON.stringify(p.item).slice(0, 150));
      break;
    case 'thread/realtime/sdp':
      console.log('[sdp answer] first line:', p.sdp.split('\r\n')[0]);
      break;
    case 'thread/realtime/error':
      console.log('[ERROR]', p.message);
      break;
    case 'thread/realtime/closed':
      console.log('[closed]', p.reason);
      break;
    default:
      console.log("[notif]", m.method, JSON.stringify(m.params||{}).slice(0,150));
  }
};
ws.onopen = async () => {
  await send('initialize', { clientInfo: { name: 'voice-probe3', title: null, version: '0.0.1' }, capabilities: { experimentalApi: true } });
  const t = await send('thread/start', { ephemeral: true });
  const threadId = t.result?.thread?.id;
  console.log('threadId =', threadId);
  await send('thread/realtime/start', {
    threadId,
    transport: { type: 'webrtc', sdp: SDP_OFFER },
    voice: 'marin',
    outputModality: 'audio',
    version: 'v3',
  });
  setTimeout(async () => {
    console.log('\n=== RESULTS ===');
    console.log('user transcript:', transcripts.user);
    console.log('assistant transcript:', transcripts.assistant);
    console.log('audio chunks:', audio.length, 'bytes:', audio.reduce((a, b) => a + b.length, 0));
    if (audio.length) {
      require('fs').writeFileSync('probe_output.raw', Buffer.concat(audio));
      console.log('saved probe_output.raw (check sampleRate log above)');
    }
    await send('thread/realtime/stop', { threadId }).catch(() => {});
    ws.close();
    setTimeout(() => process.exit(0), 1000);
  }, 45000);
};
ws.onerror = (e) => console.error('WS error', e.message ?? e);
ws.onclose = (e) => console.log('closed', e.code, e.reason || '');
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import { WebSocket } from 'ws';

import { VoiceCall, realtimeConfiguration, safeProviderReason, classifyProviderError } from '../lib/call-session.mjs';
import { loadConfig } from '../lib/config.mjs';

class FakeSocket extends EventEmitter {
  constructor(state = WebSocket.OPEN) {
    super();
    this.readyState = state;
    this.bufferedAmount = 0;
    this.sent = [];
    this.terminateCalls = 0;
    this.closeCalls = 0;
  }
  send(payload, callback) {
    if (this.readyState !== WebSocket.OPEN) throw new Error('fake socket is not open');
    this.sent.push(JSON.parse(payload));
    callback?.();
  }
  receive(event) { this.emit('message', Buffer.from(JSON.stringify(event)), false); }
  open() { this.readyState = WebSocket.OPEN; this.emit('open'); }
  close() { this.closeCalls += 1; this.readyState = WebSocket.CLOSING; }
  completeClose() { this.readyState = WebSocket.CLOSED; this.emit('close'); }
  terminate() {
    this.terminateCalls += 1;
    if (this.readyState !== WebSocket.CLOSED) this.completeClose();
  }
  ping() { this.emit('pong'); }
}

function setup(t, overrides = {}, admitResult = true) {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const config = {
    ...loadConfig({
      BRIDGE_SECRET: 'TEST_ONLY_NOT_A_REAL_SECRET_0123456789abcdef',
      ALLOWED_CALLERS: '+46700000001',
      ELKS_VOICE_NUMBER: '+4680000001',
      ELKS_WEBSOCKET_NUMBER: 'synthetic-websocket-number',
    }),
    greetingGuardMs: 0,
    greetingDelayMs: 0,
    interruptsEnabled: true,
    ...overrides,
  };
  const phone = new FakeSocket();
  const ai = new FakeSocket(WebSocket.CONNECTING);
  const done = [];
  const logs = [];
  const connections = [];
  const admissions = [];
  const call = new VoiceCall(phone, config, {
    connectAI: safetyId => { connections.push(safetyId); return ai; },
    admit: callId => { admissions.push(callId); return admitResult; },
    onDone: completed => done.push(completed),
    log: row => logs.push(row),
  });
  const advance = ms => {
    // Keep the monotonic clock consistent with interval execution without sleeping.
    for (let left = ms; left > 0;) {
      const step = Math.min(50, left);
      now += step;
      t.mock.timers.tick(step);
      left -= step;
    }
  };
  const hello = (changes = {}) => phone.receive({
    t: 'hello', callid: 'c_synthetic_call_001',
    from: '+46700000001', to: config.websocketNumber, ...changes,
  });
  const ready = () => {
    hello();
    ai.open();
    ai.receive({ type: 'session.created', session: { id: 'synthetic_ai_session' } });
    const update = ai.sent.find(event => event.type === 'session.update');
    assert.ok(update, 'the session must be configured before it is used');
    ai.receive({ type: 'session.updated', session: structuredClone(update.session) });
  };
  const beginOutput = (id, bytes = 8000) => {
    ai.receive({ type: 'response.created', response: { id } });
    ai.receive({
      type: 'response.output_audio.delta', response_id: id,
      item_id: `item_${id}`, content_index: 0,
      delta: Buffer.alloc(bytes, 0xd5).toString('base64'),
    });
  };
  t.after(() => {
    call.finish('test_cleanup');
    phone.completeClose();
    ai.completeClose();
  });
  return { call, phone, ai, config, done, logs, connections, admissions, advance, hello, ready, beginOutput };
}

const events = (socket, type) => socket.sent.filter(event => (event.type ?? event.t) === type);

test('a caller outside the explicit pilot list cannot open a paid AI connection', t => {
  const h = setup(t);
  h.hello({ from: '+46700000002' });
  assert.equal(h.connections.length, 0);
  assert.equal(h.admissions.length, 0);
  assert.equal(h.call.finished, true);
  assert.equal(h.logs.at(-1).reason, 'invalid_hello');
  h.phone.completeClose();
  assert.equal(h.done.length, 1);
});

test('a rejected admission cannot open an AI connection even with a valid hello', t => {
  const h = setup(t, {}, false);
  h.hello();
  assert.equal(h.admissions.length, 1);
  assert.equal(h.connections.length, 0);
  assert.equal(h.logs.at(-1).reason, 'admission_denied');
});

test('startup audio waits for an acknowledged compatible AI configuration', t => {
  const h = setup(t);
  h.hello();
  const samples = Buffer.from([0, 1, 2, 3, 254, 255, 160, 128]).toString('base64');
  h.phone.receive({ t: 'audio', data: samples });
  assert.equal(events(h.ai, 'input_audio_buffer.append').length, 0);
  assert.equal(h.connections.length, 1);
  assert.match(h.connections[0], /^[a-f0-9]{64}$/);
  assert.equal(h.connections[0].includes('+46700000001'), false);
  h.ai.open();
  h.ai.receive({ type: 'session.created', session: { id: 'synthetic_ai_session' } });
  const update = events(h.ai, 'session.update')[0];
  assert.equal(update.session.audio.input.format.type, 'audio/pcma');
  assert.equal(update.session.audio.output.format.type, 'audio/pcma');
  assert.deepEqual(update.session.tools, []);
  assert.equal(events(h.ai, 'input_audio_buffer.append').length, 0);
  assert.equal(events(h.ai, 'response.create').length, 0);
  h.ai.receive({ type: 'session.updated', session: structuredClone(update.session) });
  assert.deepEqual(events(h.ai, 'input_audio_buffer.append').map(event => event.audio), [samples]);
  assert.equal(events(h.ai, 'response.create').length, 1);
  h.phone.receive({ t: 'audio', data: samples });
  assert.equal(events(h.ai, 'input_audio_buffer.append').length, 2);
  assert.equal(h.call.finished, false);
});

test('an incompatible AI audio format ends the call before buffered audio or greeting is sent', t => {
  const h = setup(t);
  h.hello();
  h.phone.receive({ t: 'audio', data: Buffer.alloc(80, 0xd5).toString('base64') });
  h.ai.open();
  h.ai.receive({ type: 'session.created' });
  const session = structuredClone(events(h.ai, 'session.update')[0].session);
  session.audio.output.format = { type: 'audio/pcm', rate: 24000 };
  h.ai.receive({ type: 'session.updated', session });
  assert.equal(h.call.finished, true);
  assert.equal(h.logs.at(-1).reason, 'incompatible_ai_configuration');
  assert.equal(events(h.ai, 'input_audio_buffer.append').length, 0);
  assert.equal(events(h.ai, 'response.create').length, 0);
});

test('barge-in clears unplayed audio even after response.done, without counting sent audio as heard', t => {
  const h = setup(t);
  h.ready();
  h.beginOutput('resp_A', 8000);
  assert.equal(events(h.phone, 'audio').length, 1);
  h.ai.receive({ type: 'response.done', response: { id: 'resp_A', status: 'completed' } });
  h.ai.receive({ type: 'input_audio_buffer.speech_started' });
  assert.equal(events(h.phone, 'interrupt').length, 1);
  assert.deepEqual(events(h.ai, 'conversation.item.truncate').at(-1), {
    type: 'conversation.item.truncate', item_id: 'item_resp_A', content_index: 0, audio_end_ms: 0,
  });
  const oldAudioCount = events(h.phone, 'audio').length;
  h.ai.receive({
    type: 'response.output_audio.delta', response_id: 'resp_A', item_id: 'item_resp_A', content_index: 0,
    delta: Buffer.alloc(800, 0xd5).toString('base64'),
  });
  h.advance(1000);
  assert.equal(events(h.phone, 'audio').length, oldAudioCount);
  h.beginOutput('resp_B', 800);
  const sent = h.phone.sent;
  assert.equal(sent.at(-1).t, 'audio');
  assert.equal(sent.at(-2).t, 'sending');
  assert.equal(events(h.phone, 'audio').length, oldAudioCount + 1);
});

test('normal calls never send sync and announce the format before every reply', t => {
  const h = setup(t);
  h.ready();
  h.beginOutput('resp_A', 8000);
  h.ai.receive({ type: 'response.done', response: { id: 'resp_A', status: 'completed' } });
  h.advance(2000);
  assert.equal(events(h.phone, 'audio').length, 10);
  h.beginOutput('resp_B', 800);
  h.ai.receive({ type: 'response.done', response: { id: 'resp_B', status: 'completed' } });
  h.advance(500);
  assert.equal(events(h.phone, 'sync').length, 0, '46elks advises against sync for live AI audio');
  const kinds = h.phone.sent.filter(x => x.t === 'sending' || x.t === 'audio').map(x => x.t);
  assert.equal(kinds.filter(x => x === 'sending').length, 3, 'initial + one per reply');
  assert.equal(kinds.at(-2), 'sending');
});

test('interruption truncates at the estimated played position, not at sent bytes', t => {
  const h = setup(t);
  h.ready();
  h.beginOutput('resp_A', 8000);
  h.advance(300);
  const sentMs = h.call.output.sent / 8;
  h.ai.receive({ type: 'input_audio_buffer.speech_started' });
  assert.equal(events(h.phone, 'interrupt').length, 1);
  const end = events(h.ai, 'conversation.item.truncate').at(-1).audio_end_ms;
  assert.ok(end > 0 && end < sentMs, `played ${end} ms must be below sent ${sentMs} ms`);
  assert.equal(h.call.queuedBytes, 0);
});

test('caller speech after a reply has finished playing does not interrupt or truncate', t => {
  const h = setup(t);
  h.ready();
  h.beginOutput('resp_A', 800);
  h.ai.receive({ type: 'response.done', response: { id: 'resp_A', status: 'completed' } });
  h.advance(1000);
  h.ai.receive({ type: 'input_audio_buffer.speech_started' });
  assert.equal(events(h.phone, 'interrupt').length, 0);
  assert.equal(events(h.ai, 'conversation.item.truncate').length, 0);
});

test('provider error is distinguished from caller hangup without logging raw messages', t => {
  const h = setup(t);
  h.ready();
  h.beginOutput('resp_A', 800);
  h.phone.receive({ t: 'bye', reason: 'error', message: 'audio buffer failure PRIVATE_TOKEN' });
  const bye = h.logs.find(x => x.event === 'provider_bye');
  assert.equal(bye.error_category, 'buffer');
  assert.equal(bye.ms_since_last_frame, 0);
  assert.equal(bye.sync_sent_count, 0);
  assert.equal(bye.pending_sync, false);
  assert.equal(bye.queued_bytes, 0);
  assert.equal(h.logs.find(x => x.event === 'call_ended').reason, 'provider_error');
  assert.equal(JSON.stringify(h.logs).includes('PRIVATE_TOKEN'), false);
  assert.equal(safeProviderReason('done'), 'done');
});

test('AI startup timeout aborts a pending connection and finalizes only once', t => {
  const h = setup(t, { aiTimeoutMs: 250, closeTimeoutMs: 100 });
  h.hello();
  assert.equal(h.ai.readyState, WebSocket.CONNECTING);
  h.advance(250);
  assert.equal(h.call.finished, true);
  assert.equal(h.ai.readyState, WebSocket.CLOSED);
  assert.equal(h.ai.terminateCalls, 1);
  h.phone.completeClose();
  h.ai.emit('close');
  h.phone.emit('close');
  h.call.finish('duplicate_finish');
  h.advance(500);
  assert.equal(h.done.length, 1);
  assert.equal(h.connections.length, 1);
  assert.equal(events(h.ai, 'session.update').length, 0);
});

test('phone hangup during pending AI connection leaves no later cleanup timer or reconnect', t => {
  const h = setup(t, { closeTimeoutMs: 100 });
  h.hello();
  h.phone.completeClose();
  assert.equal(h.call.finished, true);
  assert.equal(h.done.length, 1);
  const terminations = h.ai.terminateCalls;
  h.advance(1000);
  assert.equal(h.done.length, 1);
  assert.equal(h.connections.length, 1);
  assert.equal(h.ai.terminateCalls, terminations, 'a released call must not retain a second termination timer');
  assert.equal(h.phone.terminateCalls, 0, 'the already-closed phone must not retain a termination timer');
});

test('duration limit ends an active call and releases its slot once even without a close reply', t => {
  const h = setup(t, { maxCallMs: 250, closeTimeoutMs: 100 });
  h.ready();
  h.advance(250);
  assert.equal(h.logs.at(-1).reason, 'duration_limit');
  assert.equal(h.call.finished, true);
  h.advance(100);
  assert.equal(h.done.length, 1);
  assert.equal(h.ai.readyState, WebSocket.CLOSED);
  assert.equal(h.phone.readyState, WebSocket.CLOSED);
});

test('startup input buffering has a hard cap while the AI is not ready', t => {
  const h = setup(t);
  h.hello();
  h.phone.receive({ t: 'audio', data: Buffer.alloc(40000, 0xd5).toString('base64') });
  h.phone.receive({ t: 'audio', data: Buffer.alloc(8, 0xd5).toString('base64') });
  assert.equal(h.call.finished, true);
  assert.equal(h.logs.at(-1).reason, 'input_queue_limit');
  assert.equal(events(h.ai, 'input_audio_buffer.append').length, 0);
  assert.equal(h.call.inputBytes, 0);
});

test('output generation cannot accumulate beyond the bounded playback queue', t => {
  const h = setup(t, { maxOutputBytes: 1600 });
  h.ready();
  h.beginOutput('resp_A', 1600); // Sends one frame, leaving 800 bytes queued.
  h.ai.receive({
    type: 'response.output_audio.delta', response_id: 'resp_A', item_id: 'item_resp_A', content_index: 0,
    delta: Buffer.alloc(1600, 0xd5).toString('base64'),
  });
  assert.equal(h.call.finished, true);
  assert.equal(h.logs.at(-1).reason, 'output_queue_limit');
  assert.equal(h.call.queuedBytes, 0);
  assert.equal(h.call.queue.length, 0);
});

test('socket backpressure ends the session instead of creating another unbounded queue', t => {
  const h = setup(t);
  h.ready();
  h.phone.bufferedAmount = h.config.maxBufferedBytes;
  h.beginOutput('resp_A', 800);
  assert.equal(h.call.finished, true);
  assert.equal(h.logs.at(-1).reason, 'backpressure');
  assert.equal(events(h.phone, 'audio').length, 0);
});

test('provider transcripts, caller numbers, provider call IDs, and master credentials never enter logs', t => {
  const h = setup(t);
  h.ready();
  h.ai.receive({ type: 'response.output_audio_transcript.delta', delta: 'PRIVATE_TRANSCRIPT_MARKER' });
  h.ai.receive({ type: 'error', error: { message: 'PRIVATE_ERROR_CONTENT_MARKER' } });
  const output = JSON.stringify(h.logs);
  for (const forbidden of [
    '+46700000001', 'c_synthetic_call_001', h.config.secret,
    'PRIVATE_TRANSCRIPT_MARKER', 'PRIVATE_ERROR_CONTENT_MARKER',
  ]) assert.equal(output.includes(forbidden), false, `the logs leaked ${forbidden}`);
  assert.ok(h.logs.every(row => row.session === h.call.id));
});


test('provider end reason is classified without logging arbitrary provider messages', t => {
  const h = setup(t);
  h.ready();
  h.phone.receive({ t: 'bye', reason: 'hangup', message: 'A caller name or untrusted provider diagnostic' });
  assert.equal(h.logs.find(x => x.event === 'provider_bye').reason, 'hangup');
  const end = h.logs.find(x => x.event === 'call_ended');
  assert.equal(end.provider_reason, 'hangup');
  assert.equal(end.reason, 'caller_ended');
  assert.equal(end.ai_audio_generated, false);
  assert.equal(JSON.stringify(h.logs).includes('caller name'), false);
  assert.equal(safeProviderReason('secret-token-here'), 'other');
  assert.equal(safeProviderReason({ reason: 'hangup' }), 'other');
});

test('VAD without AI playback does not interrupt the telephony playback state', t => {
  const h = setup(t);
  h.ready();
  h.ai.receive({ type: 'input_audio_buffer.speech_started' });
  assert.equal(events(h.phone, 'interrupt').length, 0);
  assert.equal(events(h.phone, 'sending').length, 1);
  assert.equal(h.call.needsSending, false);
  assert.ok(h.logs.some(x => x.event === 'speech_detected_without_playback'));
});

test('diagnostic counters describe audio flow without recording audio or transcript', t => {
  const h = setup(t);
  h.ready();
  h.phone.receive({ t: 'audio', data: Buffer.alloc(160, 0xd5).toString('base64') });
  h.beginOutput('resp_diagnostics', 800);
  h.phone.receive({ t: 'bye', reason: 'secret-provider-detail', message: 'PRIVATE_END_MESSAGE' });
  const end = h.logs.find(x => x.event === 'call_ended');
  assert.equal(end.input_packets, 1);
  assert.equal(end.output_packets, 1);
  assert.equal(end.output_bytes, 800);
  assert.equal(end.ai_audio_generated, true);
  assert.equal(end.provider_reason, 'other');
  assert.ok(h.logs.some(x => x.event === 'input_audio_started'));
  assert.ok(h.logs.some(x => x.event === 'ai_first_audio'));
  assert.ok(!JSON.stringify(h.logs).includes('PRIVATE_END_MESSAGE'));
});


test('isolated silence probe never opens OpenAI and acknowledges playback before bye', t => {
  const h = setup(t, { audioProbeMode: 'silence' });
  h.hello();
  assert.equal(h.connections.length, 0);
  assert.deepEqual(events(h.phone, 'sending'), [{ t: 'sending', format: 'alaw' }]);
  assert.equal(events(h.phone, 'listening').length, 0);
  const audio = events(h.phone, 'audio');
  assert.equal(audio.length, 1);
  assert.equal(Buffer.from(audio[0].data, 'base64').length, 16000);
  assert.equal(Buffer.from(audio[0].data, 'base64').every(x => x === 0xd5), true);
  assert.equal(events(h.phone, 'sync').length, 1);
  assert.equal(events(h.phone, 'bye').length, 0);
  h.phone.receive({ t: 'sync' });
  assert.equal(events(h.phone, 'bye').length, 1);
  assert.ok(h.logs.some(x => x.event === 'transport_probe_playback_ack'));
  h.phone.receive({ t: 'bye', reason: 'hangup' });
  const result = h.logs.find(x => x.event === 'call_ended');
  assert.equal(result.probe_acknowledged, true);
  assert.equal(result.probe_mode, 'silence');
  assert.equal(h.connections.length, 0);
});

test('probe detects provider error before sync and logs only safe categories', t => {
  const h = setup(t, { audioProbeMode: 'silence' });
  h.hello();
  h.phone.receive({ t: 'bye', reason: 'error', message: 'invalid audio payload including SENSITIVE' });
  const bye = h.logs.find(x => x.event === 'provider_bye');
  assert.equal(bye.reason, 'error');
  assert.equal(bye.error_category, 'audio_payload');
  assert.equal(JSON.stringify(h.logs).includes('SENSITIVE'), false);
  assert.equal(h.logs.find(x => x.event === 'call_ended').probe_acknowledged, false);
  assert.equal(h.connections.length, 0);
});

test('probe timeout is bounded and does not create a paid session', t => {
  const h = setup(t, { audioProbeMode: 'silence' });
  h.hello();
  h.advance(8050);
  assert.equal(h.call.finished, true);
  assert.equal(h.logs.find(x => x.event === 'call_ended').reason, 'probe_timeout');
  assert.equal(h.connections.length, 0);
});

test('provider error classification does not reproduce free text or sensitive content', () => {
  assert.equal(classifyProviderError('Invalid audio payload, secret abc'), 'audio_payload');
  assert.equal(classifyProviderError('Unknown message type'), 'protocol');
  assert.equal(classifyProviderError('Unsupported audio format'), 'audio_format');
  assert.equal(classifyProviderError('confidential customer details'), 'unspecified');
  assert.equal(classifyProviderError({message:'x'}), 'unspecified');
});


test('paced_silence sends 20 separate 800-byte packets at controlled intervals with one sync', t => {
  const h = setup(t, { audioProbeMode: 'paced_silence' });
  h.hello();
  assert.equal(h.connections.length, 0);
  assert.equal(events(h.phone, 'sending').length, 1);
  assert.equal(events(h.phone, 'listening').length, 0);
  assert.equal(events(h.phone, 'audio').length, 0);
  h.advance(50);
  assert.equal(events(h.phone, 'audio').length, 1);
  h.advance(50);
  assert.equal(events(h.phone, 'audio').length, 1);
  h.advance(100);
  assert.equal(events(h.phone, 'audio').length, 2);
  h.advance(1800);
  const packets = events(h.phone, 'audio');
  assert.equal(packets.length, 20);
  for (const packet of packets) {
    const bytes = Buffer.from(packet.data, 'base64');
    assert.equal(bytes.length, 800);
    assert.equal(bytes.every(x => x === 0xd5), true);
  }
  assert.equal(events(h.phone, 'sync').length, 1);
  assert.equal(events(h.phone, 'bye').length, 0);
  assert.ok(h.logs.some(row => row.event === 'transport_probe_frames_sent' && row.frames === 20));
  h.phone.receive({ t: 'sync' });
  assert.equal(events(h.phone, 'bye').length, 1);
  h.phone.receive({ t: 'bye', reason: 'normal' });
  const ended = h.logs.find(row => row.event === 'call_ended');
  assert.equal(ended.probe_mode, 'paced_silence');
  assert.equal(ended.probe_acknowledged, true);
  assert.equal(ended.output_packets, 20);
  assert.equal(ended.output_bytes, 16000);
  assert.equal(h.connections.length, 0);
});

test('paced_silence cannot accept early or duplicate sync as playback confirmation', t => {
  const h = setup(t, { audioProbeMode: 'paced_silence' });
  h.hello();
  h.phone.receive({ t: 'sync' });
  assert.equal(h.call.probeAcknowledged, false);
  assert.equal(events(h.phone, 'bye').length, 0);
  h.advance(2000);
  h.phone.receive({ t: 'sync' });
  h.phone.receive({ t: 'sync' });
  assert.equal(events(h.phone, 'bye').length, 1);
});

test('paced_silence aborts on provider error without creating OpenAI session', t => {
  const h = setup(t, { audioProbeMode: 'paced_silence' });
  h.hello();
  h.advance(300);
  h.phone.receive({ t: 'bye', reason: 'error', message: 'invalid audio data with INTERNAL_SECRET' });
  assert.equal(h.call.finished, true);
  const ended = h.logs.find(row => row.event === 'call_ended');
  assert.equal(ended.provider_error_category, 'audio_payload');
  assert.equal(ended.probe_acknowledged, false);
  assert.equal(h.connections.length, 0);
  assert.equal(JSON.stringify(h.logs).includes('INTERNAL_SECRET'), false);
});

test('paced_silence stops with bounded timeout when provider never acknowledges', t => {
  const h = setup(t, { audioProbeMode: 'paced_silence' });
  h.hello();
  h.advance(12_050);
  assert.equal(h.call.finished, true);
  assert.equal(h.logs.find(row => row.event === 'call_ended').reason, 'probe_timeout');
  assert.equal(h.connections.length, 0);
});

test('line noise during the greeting neither reaches the AI nor erases the greeting', t => {
  const h = setup(t, { greetingGuardMs: 8000 });
  h.hello();
  const noise = Buffer.alloc(160, 0xd4).toString('base64');
  h.phone.receive({ t: 'audio', data: noise });
  h.ai.open();
  h.ai.receive({ type: 'session.created' });
  h.ai.receive({ type: 'session.updated', session: structuredClone(events(h.ai, 'session.update')[0].session) });
  assert.equal(events(h.ai, 'input_audio_buffer.append').length, 0, 'startup noise is discarded');
  h.beginOutput('resp_greet', 8000);
  h.phone.receive({ t: 'audio', data: noise });
  h.ai.receive({ type: 'input_audio_buffer.speech_started' });
  assert.equal(events(h.phone, 'interrupt').length, 0);
  assert.equal(events(h.ai, 'input_audio_buffer.append').length, 0);
  h.ai.receive({ type: 'response.done', response: { id: 'resp_greet', status: 'completed' } });
  h.advance(1500);
  assert.equal(events(h.ai, 'input_audio_buffer.clear').length, 1, 'guard ends once the greeting has played');
  h.phone.receive({ t: 'audio', data: noise });
  assert.equal(events(h.ai, 'input_audio_buffer.append').length, 1, 'caller is heard after the greeting');
  assert.equal(h.call.finished, false);
});

test('the greeting guard has a hard time limit even if the greeting never finishes', t => {
  const h = setup(t, { greetingGuardMs: 2000 });
  h.ready();
  h.advance(2100);
  h.phone.receive({ t: 'audio', data: Buffer.alloc(160, 0xd5).toString('base64') });
  assert.equal(events(h.ai, 'input_audio_buffer.append').length, 1);
});

test('audio in a further item of the same reply keeps playing instead of ending the call', t => {
  const h = setup(t);
  h.ready();
  h.beginOutput('resp_A', 800);
  h.ai.receive({
    type: 'response.output_audio.delta', response_id: 'resp_A', item_id: 'item_second', content_index: 1,
    delta: Buffer.alloc(800, 0xd5).toString('base64'),
  });
  h.advance(300);
  assert.equal(h.call.finished, false);
  assert.equal(events(h.phone, 'audio').length, 2);
  h.ai.receive({ type: 'input_audio_buffer.speech_started' });
  assert.equal(events(h.ai, 'conversation.item.truncate').at(-1).item_id, 'item_second');
});

test('with interruptions off, caller sound during an AI reply neither stops it nor reaches the AI', t => {
  const h = setup(t, { interruptsEnabled: false });
  h.ready();
  const update = events(h.ai, 'session.update').at(-1);
  assert.equal(update.session.audio.input.turn_detection.interrupt_response, false);
  h.beginOutput('resp_A', 8000);
  const appendsBefore = events(h.ai, 'input_audio_buffer.append').length;
  h.phone.receive({ t: 'audio', data: Buffer.alloc(160, 0xd5).toString('base64') });
  assert.equal(events(h.ai, 'input_audio_buffer.append').length, appendsBefore);
  h.ai.receive({ type: 'input_audio_buffer.speech_started' });
  h.beginOutput('resp_B', 800);
  assert.equal(events(h.phone, 'interrupt').length, 0);
  assert.equal(events(h.ai, 'conversation.item.truncate').length, 0);
  assert.ok(h.logs.some(row => row.event === 'caller_speech_ignored'));
  h.ai.receive({ type: 'response.done', response: { id: 'resp_B', status: 'completed' } });
  h.advance(3000);
  h.phone.receive({ t: 'audio', data: Buffer.alloc(160, 0xd5).toString('base64') });
  assert.equal(events(h.ai, 'input_audio_buffer.append').length, appendsBefore + 1);
});

test('the deployed default keeps interruptions off', () => {
  assert.equal(realtimeConfiguration({ voice: 'marin', interruptsEnabled: loadConfig({
    BRIDGE_SECRET: 'TEST_ONLY_NOT_A_REAL_SECRET_0123456789abcdef', ALLOWED_CALLERS: '+46700000001',
    ELKS_VOICE_NUMBER: '+4680000001', ELKS_WEBSOCKET_NUMBER: 'synthetic-websocket-number',
  }).interruptsEnabled }).session.audio.input.turn_detection.interrupt_response, false);
});

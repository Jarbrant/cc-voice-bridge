import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import { WebSocket } from 'ws';
import { realtimeConfiguration, VoiceCall } from '../lib/call-session.mjs';
import { loadConfig } from '../lib/config.mjs';

class FakeSocket extends EventEmitter {
  readyState = WebSocket.OPEN;
  bufferedAmount = 0;
  sent = [];
  send(payload, callback) { this.sent.push(JSON.parse(payload)); callback?.(); }
  terminate() { this.readyState = WebSocket.CLOSED; this.emit('close', 1000); }
  close() { this.terminate(); }
  ping() { this.emit('pong'); }
}

function setup(t) {
  const phone = new FakeSocket();
  const ai = new FakeSocket();
  const logs = [];
  const completed = [];
  const config = loadConfig({
    BRIDGE_SECRET: 'TEST_ONLY_NOT_A_REAL_SECRET_0123456789abcdef',
    ALLOWED_CALLERS: '+46700000001',
    ELKS_VOICE_NUMBER: '+4680000001',
    ELKS_WEBSOCKET_NUMBER: 'synthetic-websocket-number',
  });
  const call = new VoiceCall(phone, config, {
    connectAI: () => ai, admit: () => true,
    onDone: value => completed.push(value), log: value => logs.push(value),
  });
  const receive = event => call.onAI(Buffer.from(JSON.stringify(event)), false);
  call.onElks(Buffer.from(JSON.stringify({
    t: 'hello', callid: 'c_synthetic_call_001', from: '+46700000001', to: config.websocketNumber,
  })), false);
  receive({ type: 'session.created' });
  t.after(() => { call.finish('test_cleanup'); phone.terminate(); ai.terminate(); });
  return { phone, ai, logs, completed, call, receive };
}

test('session configuration omits model-specific reasoning', () => {
  const { session } = realtimeConfiguration({ voice: 'coral' });
  assert.equal(Object.hasOwn(session, 'reasoning'), false);
});

test('phone turn detection preserves the 450 ms silence window', () => {
  const { session } = realtimeConfiguration({ voice: 'coral' });
  assert.equal(session.audio.input.turn_detection.silence_duration_ms, 450);
});

test('phone trial uses threshold 0.28', () => {
  const { session } = realtimeConfiguration({ voice: 'coral' });
  assert.equal(session.audio.input.turn_detection.threshold, 0.28);
});

test('known AI rejection is diagnosed safely and closes startup exactly once', t => {
  const h = setup(t);
  h.receive({ type: 'error', error: {
    code: 'unknown_parameter', type: 'invalid_request_error', param: 'session.reasoning',
    message: 'PRIVATE_API_ERROR_MESSAGE', event_id: 'PRIVATE_REMOTE_EVENT_ID',
  } });
  assert.deepEqual(h.logs.find(row => row.event === 'ai_api_error'), {
    event: 'ai_api_error', session: h.call.id, code: 'unknown_parameter',
    type: 'invalid_request_error', param: 'session.reasoning', stage: 'startup',
  });
  assert.equal(h.call.finished, true);
  assert.equal(h.ai.sent.filter(row => row.type === 'response.create').length, 0);
  assert.equal(h.phone.sent.filter(row => row.t === 'bye').length, 1);
  h.receive({ type: 'error', error: { code: 'unknown_parameter' } });
  h.phone.terminate();
  assert.equal(h.completed.length, 1);
  assert.equal(h.logs.filter(row => row.event === 'call_ended').length, 1);
  const output = JSON.stringify(h.logs);
  assert.equal(output.includes('PRIVATE_API_ERROR_MESSAGE'), false);
  assert.equal(output.includes('PRIVATE_REMOTE_EVENT_ID'), false);
});

test('unknown AI diagnostic fields cannot leak arbitrary content', t => {
  const h = setup(t);
  const update = h.ai.sent.find(row => row.type === 'session.update');
  h.receive({ type: 'session.updated', session: update.session });
  h.receive({ type: 'error', error: {
    code: 'PRIVATE_CODE', type: 'PRIVATE_TYPE', param: 'PRIVATE_PARAM', message: 'PRIVATE_MESSAGE',
  } });
  const diagnostic = h.logs.find(row => row.event === 'ai_api_error');
  assert.equal(diagnostic.code, 'other');
  assert.equal(diagnostic.type, 'other');
  assert.equal(diagnostic.param, 'other');
  assert.equal(diagnostic.stage, 'conversation');
  assert.equal(JSON.stringify(h.logs).includes('PRIVATE_'), false);
});

test('phone trial omits input noise reduction', () => {
  const { session } = realtimeConfiguration({ voice: 'coral' });
  assert.equal(Object.hasOwn(session.audio.input, 'noise_reduction'), false);
});


test('greeting waits 1200 ms after AI configuration and startup sound stays blocked', t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const h = setup(t);
  const update = h.ai.sent.find(row => row.type === 'session.update');
  h.receive({ type: 'session.updated', session: update.session });
  assert.equal(h.ai.sent.filter(row => row.type === 'response.create').length, 0);
  h.call.onElks(Buffer.from(JSON.stringify({ t: 'audio', data: Buffer.alloc(160, 0xd5).toString('base64') })), false);
  assert.equal(h.ai.sent.filter(row => row.type === 'input_audio_buffer.append').length, 0);
  now = 1199;
  t.mock.timers.tick(1199);
  assert.equal(h.ai.sent.filter(row => row.type === 'response.create').length, 0);
  now = 1200;
  t.mock.timers.tick(1);
  assert.equal(h.ai.sent.filter(row => row.type === 'response.create').length, 1);
  now = 8001;
  t.mock.timers.tick(6801);
  assert.equal(h.call.greetingGuardActive(), true, 'delay must not shorten the 8000 ms greeting guard');
  now = 9201;
  t.mock.timers.tick(1200);
  assert.equal(h.call.greetingGuardActive(), false);
  assert.equal(h.ai.sent.filter(row => row.type === 'response.create').length, 1);
});

test('hangup during the 1200 ms wait cancels the greeting', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const h = setup(t);
  const update = h.ai.sent.find(row => row.type === 'session.update');
  h.receive({ type: 'session.updated', session: update.session });
  h.call.onElks(Buffer.from(JSON.stringify({ t: 'bye', reason: 'hangup' })), false);
  t.mock.timers.tick(2000);
  assert.equal(h.call.finished, true);
  assert.equal(h.ai.sent.filter(row => row.type === 'response.create').length, 0);
});

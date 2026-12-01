import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { loadConfig } from '../lib/config.mjs';
import { createBridge } from '../lib/bridge.mjs';

const SECRET = 'fixture-only-bridge-password-never-use-this-live';
const CALLER = '+46700000001';
const VOICE = '+46800000001';
const WS_NUMBER = 'websocket-test-number';

async function until(check, timeout = 1500) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for fixture state');
    await delay(5);
  }
}

async function fixture(t, { env = {}, config: overrides = {}, autoConfigure = true } = {}) {
  const aiServer = http.createServer();
  const aiWss = new WebSocketServer({ server: aiServer });
  const aiSockets = [], aiMessages = [], logs = [];
  let connections = 0;
  aiWss.on('connection', socket => {
    aiSockets.push(socket);
    socket.on('error', () => {});
    socket.on('message', data => {
      const event = JSON.parse(data.toString());
      aiMessages.push(event);
      if (autoConfigure && event.type === 'session.update') socket.send(JSON.stringify({ type: 'session.updated', session: event.session }));
    });
    socket.send(JSON.stringify({ type: 'session.created', session: { id: 'synthetic-session' } }));
  });
  aiServer.listen(0, '127.0.0.1');
  await once(aiServer, 'listening');
  const config = {
    ...loadConfig({ BRIDGE_SECRET: SECRET, OPENAI_API_KEY: 'synthetic-key-do-not-log', PILOT_ENABLED: 'true',
      ELKS_VOICE_NUMBER: VOICE, ELKS_WEBSOCKET_NUMBER: WS_NUMBER, ALLOWED_CALLERS: CALLER, ...env }),
    closeTimeoutMs: 30, helloTimeoutMs: 200, ...overrides,
  };
  const bridge = createBridge(config, {
    providerIps: new Set(['127.0.0.1']), log: event => logs.push(event),
    connectAI: () => { connections++; return new WebSocket(`ws://127.0.0.1:${aiServer.address().port}`); },
  });
  bridge.server.listen(0, '127.0.0.1');
  await once(bridge.server, 'listening');
  const base = `http://127.0.0.1:${bridge.server.address().port}`;
  const clients = [];
  t.after(async () => {
    for (const client of clients) client.terminate();
    await bridge.close();
    for (const socket of aiSockets) socket.terminate();
    aiWss.close();
    await new Promise(resolve => aiServer.close(resolve));
  });
  async function phone({ token = config.mediaToken, headers = {} } = {}) {
    const socket = new WebSocket(`${base.replace('http', 'ws')}/media/${token}`, { headers });
    clients.push(socket);
    socket.on('error', () => {});
    const messages = [];
    socket.on('message', data => {
      const event = JSON.parse(data.toString());
      messages.push(event);
      if (event.t === 'bye' && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: 'bye', reason: 'done' }));
    });
    await once(socket, 'open');
    return { socket, messages, send: event => socket.send(JSON.stringify(event)) };
  }
  return { config, bridge, base, phone, aiSockets, aiMessages, logs, connections: () => connections };
}

function hello(id = 'c-fixture-0001', from = CALLER) {
  return { t: 'hello', callid: id, from, to: 'deliberately-not-the-parent-number' };
}

test('fresh disabled deployment is healthy but cannot open paid connections', async t => {
  const f = await fixture(t, { env: { PILOT_ENABLED: 'false' } });
  assert.equal((await fetch(`${f.base}/healthz`)).status, 200);
  await assert.rejects(f.phone(), /503/);
  assert.equal(f.connections(), 0);
});

test('protected setup never exposes keys or URL tokens without authentication', async t => {
  const f = await fixture(t);
  const unauthenticated = await fetch(`${f.base}/setup`);
  assert.equal(unauthenticated.status, 401);
  const publicText = await unauthenticated.text();
  assert.ok(!publicText.includes(f.config.mediaToken));
  const response = await fetch(`${f.base}/setup`, { headers: { Authorization: `Basic ${Buffer.from(`admin:${SECRET}`).toString('base64')}` } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const html = await response.text();
  assert.ok(html.includes(`/media/${f.config.mediaToken}`));
  assert.ok(html.includes(`/call/${f.config.callToken}`));
  assert.ok(!html.includes(f.config.apiKey));
  assert.ok(!html.includes(SECRET));
});

test('wrong account token or browser origin cannot create an AI connection', async t => {
  const f = await fixture(t);
  await assert.rejects(f.phone({ token: f.config.callToken }), /403/);
  await assert.rejects(f.phone({ headers: { Origin: 'https://attacker.invalid' } }), /403/);
  assert.equal(f.connections(), 0);
});

test('Render ingress fails closed when the designated trusted header is absent', async t => {
  const f = await fixture(t, { env: { PROXY_MODE: 'render', PUBLIC_BASE_URL: 'https://fixture.onrender.com' } });
  await assert.rejects(f.phone({ headers: { 'X-Forwarded-For': '127.0.0.1' } }), /403/);
  assert.equal(f.connections(), 0);
});

test('call webhook returns the configured number, validates caller and original destination', async t => {
  const f = await fixture(t);
  const request = fields => fetch(`${f.base}/call/${f.config.callToken}`, { method: 'POST', body: new URLSearchParams(fields) });
  const accepted = await request({ callid: 'c-parent-0001', from: CALLER, to: VOICE });
  assert.deepEqual(await accepted.json(), { connect: WS_NUMBER });
  for (const fields of [
    { callid: 'c-parent-0001', from: '+46700000002', to: VOICE },
    { callid: 'c-parent-0001', from: CALLER, to: '+46800000002' },
  ]) {
    const rejected = await request(fields);
    assert.ok((await rejected.json()).hangup);
  }
  assert.equal(f.connections(), 0);
});

test('no hello, invalid metadata and replayed call ids cannot start another paid session', async t => {
  const f = await fixture(t);
  const invalid = await f.phone();
  invalid.send(hello('c-unknown-0001', '+46700000099'));
  await until(() => invalid.socket.readyState === WebSocket.CLOSED);
  assert.equal(f.connections(), 0);
  const first = await f.phone();
  first.send(hello());
  await until(() => f.connections() === 1);
  first.socket.close();
  await until(() => f.bridge.stats().active === 0);
  const duplicate = await f.phone();
  duplicate.send(hello());
  await until(() => duplicate.socket.readyState === WebSocket.CLOSED);
  assert.equal(f.connections(), 1);
  const silent = await f.phone();
  await until(() => silent.socket.readyState === WebSocket.CLOSED);
  assert.equal(f.connections(), 1);
});

test('the fourth waiting socket is refused even before any hello arrives', async t => {
  const f = await fixture(t, { config: { helloTimeoutMs: 2000 } });
  await f.phone(); await f.phone(); await f.phone();
  assert.equal(f.bridge.stats().active, 3);
  await assert.rejects(f.phone(), /503/);
  assert.equal(f.connections(), 0);
});

test('real local sockets exchange GA events and the documented G.711 audio format', async t => {
  const f = await fixture(t, { config: { greetingGuardMs: 0 } });
  const phone = await f.phone();
  phone.send(hello());
  await until(() => f.aiMessages.some(x => x.type === 'response.create'));
  assert.ok(phone.messages.some(x => x.t === 'listening' && x.format === 'alaw'));
  assert.ok(phone.messages.some(x => x.t === 'sending' && x.format === 'alaw'));
  const audio = Buffer.alloc(160, 0xd5).toString('base64');
  phone.send({ t: 'audio', data: audio });
  await until(() => f.aiMessages.some(x => x.type === 'input_audio_buffer.append'));
  assert.equal(f.aiMessages.find(x => x.type === 'input_audio_buffer.append').audio, audio);
  f.aiSockets[0].send(JSON.stringify({ type: 'response.created', response: { id: 'response-fixture-1' } }));
  f.aiSockets[0].send(JSON.stringify({ type: 'response.output_audio.delta', response_id: 'response-fixture-1', item_id: 'item-fixture-1', content_index: 0, delta: audio }));
  await until(() => phone.messages.some(x => x.t === 'audio'));
  assert.equal(phone.messages.find(x => x.t === 'audio').data, audio);
  phone.send({ t: 'bye', reason: 'hangup' });
  await until(() => f.bridge.stats().active === 0);
  assert.equal(f.logs.filter(x => x.event === 'call_ended').length, 1);
  const logs = JSON.stringify(f.logs);
  for (const forbidden of [SECRET, f.config.apiKey, CALLER, VOICE, 'c-fixture-0001', audio]) assert.ok(!logs.includes(forbidden));
});

test('hourly admission budget remains enforced after a call has ended', async t => {
  const f = await fixture(t, { env: { MAX_CALLS_PER_HOUR: '1' } });
  const first = await f.phone(); first.send(hello('c-budget-0001'));
  await until(() => f.connections() === 1);
  first.socket.close(); await until(() => f.bridge.stats().active === 0);
  const second = await f.phone(); second.send(hello('c-budget-0002'));
  await until(() => second.socket.readyState === WebSocket.CLOSED);
  assert.equal(f.connections(), 1);
});

test('binary media and oversized WebSocket messages are closed without opening AI', async t => {
  const f = await fixture(t);
  const binary = await f.phone(); binary.socket.send(Buffer.from('not protocol JSON'));
  await until(() => binary.socket.readyState === WebSocket.CLOSED);
  const huge = await f.phone(); huge.socket.send('x'.repeat(70 * 1024));
  await until(() => huge.socket.readyState === WebSocket.CLOSED);
  assert.equal(f.connections(), 0);
});

test('shutdown ends active transports and releases every reservation', async t => {
  const f = await fixture(t);
  const phone = await f.phone(); phone.send(hello());
  await until(() => f.connections() === 1);
  await f.bridge.close();
  assert.equal(f.bridge.stats().active, 0);
  assert.equal(f.bridge.stats().draining, true);
});

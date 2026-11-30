import test from 'node:test';
import assert from 'node:assert/strict';

import { deriveToken, ELKS_IPS, equalSecret, loadConfig, providerIp } from '../lib/config.mjs';

const TEST_SECRET = 'TEST_ONLY_NOT_A_REAL_SECRET_0123456789abcdef';
const TEST_API_KEY = 'test-api-key-not-valid-for-any-provider';
const baseEnv = (changes = {}) => ({ BRIDGE_SECRET: TEST_SECRET, ...changes });
const enabledEnv = (changes = {}) => baseEnv({
  PILOT_ENABLED: 'true',
  OPENAI_API_KEY: TEST_API_KEY,
  ELKS_VOICE_NUMBER: '+4680000001',
  ELKS_WEBSOCKET_NUMBER: 'synthetic-websocket-number',
  ALLOWED_CALLERS: '+46700000001',
  PUBLIC_BASE_URL: 'https://bridge.example.test',
  ...changes,
});

test('a fresh installation starts with the paid pilot disabled', () => {
  const config = loadConfig(baseEnv());
  assert.equal(config.enabled, false);
  assert.equal(config.allowedCallers.size, 0);
  assert.deepEqual(new Set(config.missing), new Set([
    'OPENAI_API_KEY', 'ELKS_VOICE_NUMBER', 'ELKS_WEBSOCKET_NUMBER', 'ALLOWED_CALLERS',
  ]));
  assert.equal(config.maxConcurrentCalls, 3);
  assert.equal(config.maxCallMs, 20 * 60 * 1000);
});

test('enabling the pilot requires every cost-protection setting', () => {
  for (const field of ['OPENAI_API_KEY', 'ELKS_VOICE_NUMBER', 'ELKS_WEBSOCKET_NUMBER', 'ALLOWED_CALLERS']) {
    const env = enabledEnv();
    delete env[field];
    assert.throws(() => loadConfig(env), error => error.message.includes(field), field);
  }
  const config = loadConfig(enabledEnv());
  assert.equal(config.enabled, true);
  assert.deepEqual(config.missing, []);
});

test('ambiguous enabled flags cannot accidentally turn on the pilot', () => {
  for (const value of ['', '1', '0', 'TRUE', 'yes', ' true', 'false ']) {
    assert.throws(() => loadConfig(enabledEnv({ PILOT_ENABLED: value })), /PILOT_ENABLED/);
  }
  assert.equal(loadConfig(enabledEnv({ PILOT_ENABLED: 'false' })).enabled, false);
});

test('a strong-length bridge secret is mandatory even while the pilot is disabled', () => {
  for (const value of ['', 'short', 'a'.repeat(31), 'a'.repeat(257), `${'a'.repeat(32)}\n`, `${'a'.repeat(32)}\r`]) {
    assert.throws(() => loadConfig(baseEnv({ BRIDGE_SECRET: value })), /BRIDGE_SECRET/);
  }
  assert.throws(() => loadConfig({}), /BRIDGE_SECRET/);
  assert.doesNotThrow(() => loadConfig(baseEnv({ BRIDGE_SECRET: 'a'.repeat(32) })));
  assert.doesNotThrow(() => loadConfig(baseEnv({ BRIDGE_SECRET: 'a'.repeat(256) })));
});

test('call and media credentials are isolated from each other and from the master secret', () => {
  const config = loadConfig(baseEnv());
  assert.match(config.callToken, /^[0-9a-f]{64}$/);
  assert.match(config.mediaToken, /^[0-9a-f]{64}$/);
  assert.notEqual(config.callToken, config.mediaToken);
  assert.notEqual(config.callToken, TEST_SECRET);
  assert.notEqual(config.mediaToken, TEST_SECRET);
  const rotated = loadConfig(baseEnv({ BRIDGE_SECRET: `${TEST_SECRET}_rotated` }));
  assert.notEqual(config.callToken, rotated.callToken);
  assert.notEqual(config.mediaToken, rotated.mediaToken);
  assert.equal(config.callToken, loadConfig(baseEnv()).callToken);
  assert.notEqual(deriveToken(TEST_SECRET, 'call'), deriveToken(TEST_SECRET, 'call:media'));
});

test('secret comparison rejects the wrong value, size, or type without throwing', () => {
  const token = deriveToken(TEST_SECRET, 'call');
  assert.equal(equalSecret(token, token), true);
  assert.equal(equalSecret(token, deriveToken(TEST_SECRET, 'media')), false);
  assert.equal(equalSecret(token, token.slice(1)), false);
  assert.equal(equalSecret(`${token}x`, token), false);
  assert.equal(equalSecret(`é${token.slice(1)}`, token), false);
  for (const value of [null, undefined, 0, {}, [token], Buffer.from(token)]) {
    assert.equal(equalSecret(value, token), false);
    assert.equal(equalSecret(token, value), false);
  }
});

test('only explicit international caller numbers are accepted', () => {
  const config = loadConfig(enabledEnv({ ALLOWED_CALLERS: ' +46700000001, +46700000002, +46700000001 ' }));
  assert.deepEqual([...config.allowedCallers], ['+46700000001', '+46700000002']);
  for (const value of ['*', '0700000001', '+046700000001', '+46 700000001', '+123456', '+1234567890123456', '+46700000001; +46700000002']) {
    assert.throws(() => loadConfig(enabledEnv({ ALLOWED_CALLERS: value })), /ALLOWED_CALLERS/);
  }
  assert.throws(() => loadConfig(enabledEnv({ ALLOWED_CALLERS: ' , ' })), /ALLOWED_CALLERS/);
  const tooMany = Array.from({ length: 21 }, (_, n) => `+4670000${String(n).padStart(4, '0')}`).join(',');
  assert.throws(() => loadConfig(enabledEnv({ ALLOWED_CALLERS: tooMany })), /ALLOWED_CALLERS/);
});

test('voice and WebSocket destinations cannot be replaced with a resource ID or URL', () => {
  for (const value of ['080000001', '+04680000001', 'https://example.test', '+4680000001\n+4680000002']) {
    assert.throws(() => loadConfig(enabledEnv({ ELKS_VOICE_NUMBER: value })), /ELKS_VOICE_NUMBER/);
  }
  for (const value of ['n0123456789abcdef', 'wss://example.test/voice', 'https://example.test', 'endpoint with spaces', 'x\\y', 'x"y', '<endpoint>', 'x'.repeat(129)]) {
    assert.throws(() => loadConfig(enabledEnv({ ELKS_WEBSOCKET_NUMBER: value })), /ELKS_WEBSOCKET_NUMBER/);
  }
});

test('public ingress requires HTTPS and rejects credentials, paths, queries and fragments', () => {
  for (const value of [
    'http://bridge.example.test', 'wss://bridge.example.test', 'ftp://bridge.example.test',
    'https://user:password@bridge.example.test', 'https://bridge.example.test/path',
    'https://bridge.example.test/?secret=should-not-be-logged', 'https://bridge.example.test/#fragment',
  ]) {
    assert.throws(() => loadConfig(baseEnv({ PUBLIC_BASE_URL: value })), /PUBLIC_BASE_URL/);
  }
  assert.equal(loadConfig(baseEnv({ PUBLIC_BASE_URL: 'https://bridge.example.test/' })).publicBaseUrl, 'https://bridge.example.test');
});

test('plain HTTP is permitted only for local development', () => {
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    assert.equal(loadConfig(baseEnv({ PUBLIC_BASE_URL: `http://${host}:3001` })).publicBaseUrl, `http://${host}:3001`);
  }
  assert.throws(() => loadConfig(baseEnv({ PUBLIC_BASE_URL: 'http://192.0.2.1:3001' })), /PUBLIC_BASE_URL/);
});

test('Render mode cannot silently fall back to a local HTTP ingress', () => {
  assert.throws(() => loadConfig(baseEnv({ PROXY_MODE: 'render' })), /HTTPS/);
  assert.throws(() => loadConfig(baseEnv({ PROXY_MODE: 'auto' })), /PROXY_MODE/);
  assert.equal(loadConfig(baseEnv({
    PROXY_MODE: 'render', RENDER_EXTERNAL_URL: 'https://test-bridge.onrender.com',
  })).publicBaseUrl, 'https://test-bridge.onrender.com');
  assert.equal(loadConfig(baseEnv({
    PROXY_MODE: 'render', RENDER_EXTERNAL_URL: 'https://test-bridge.onrender.com',
    PUBLIC_BASE_URL: 'https://bridge.example.test',
  })).publicBaseUrl, 'https://bridge.example.test');
});

test('capacity and duration cannot exceed the deliberately small pilot limits', () => {
  assert.throws(() => loadConfig(baseEnv({ MAX_CONCURRENT_CALLS: '4' })), /MAX_CONCURRENT_CALLS/);
  assert.throws(() => loadConfig(baseEnv({ MAX_CALL_SECONDS: '1201' })), /MAX_CALL_SECONDS/);
  assert.equal(loadConfig(baseEnv({ MAX_CONCURRENT_CALLS: '1', MAX_CALL_SECONDS: '10' })).maxCallMs, 10000);
  for (const field of ['PORT', 'MAX_CONCURRENT_CALLS', 'MAX_CALL_SECONDS', 'MAX_CALLS_PER_HOUR']) {
    for (const value of ['0', '-1', '', 'Infinity', 'NaN', '1.5', '1e3', ' 2 ', '2\n']) {
      assert.throws(() => loadConfig(baseEnv({ [field]: value })), error => error.message.includes(field), `${field}=${JSON.stringify(value)}`);
    }
  }
  assert.throws(() => loadConfig(baseEnv({ PORT: '65536' })), /PORT/);
  assert.throws(() => loadConfig(baseEnv({ MAX_CALLS_PER_HOUR: '101' })), /MAX_CALLS_PER_HOUR/);
});

test('provider request configuration does not permit newline or endpoint injection', () => {
  for (const value of ['test-key\nAuthorization: injected', 'test-key\rinjected']) {
    assert.throws(() => loadConfig(baseEnv({ OPENAI_API_KEY: value })), /OPENAI_API_KEY/);
  }
  for (const value of ['model?api_key=injected', 'model\nheader', 'https://example.test', 'model with spaces']) {
    assert.throws(() => loadConfig(baseEnv({ OPENAI_MODEL: value })));
  }
  for (const value of ['voice\n', 'voice-name', 'voice?key', 'MARIN']) {
    assert.throws(() => loadConfig(baseEnv({ OPENAI_VOICE: value })));
  }
  assert.equal(loadConfig(baseEnv()).model, 'gpt-realtime-2.1');
});

test('configuration error messages expose field names without echoing secret values', () => {
  const invalid = [
    ['BRIDGE_SECRET', 'SECRET_WITH_NEWLINE_MUST_NEVER_BE_LOGGED\n'],
    ['OPENAI_API_KEY', 'API_KEY_MUST_NEVER_BE_LOGGED\n'],
    ['PUBLIC_BASE_URL', 'https://USER_SECRET:PASSWORD_SECRET@bridge.example.test'],
    ['ALLOWED_CALLERS', '+46700000001;FORBIDDEN_CALLER_MARKER'],
    ['ELKS_WEBSOCKET_NUMBER', 'wss://SECRET_WS_DESTINATION.example.test'],
  ];
  for (const [field, value] of invalid) {
    assert.throws(() => loadConfig(enabledEnv({ [field]: value })), error => {
      assert.equal(error.message.includes(value), false);
      assert.doesNotMatch(error.message, /MUST_NEVER_BE_LOGGED|USER_SECRET|PASSWORD_SECRET|FORBIDDEN_CALLER_MARKER|SECRET_WS_DESTINATION/);
      return true;
    });
  }
});

const request = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers });

test('direct ingress trusts only the TCP peer, even if both forwarding headers are spoofed', () => {
  const ip = providerIp(request('192.0.2.25', {
    'x-forwarded-for': '176.10.154.199',
    'cf-connecting-ip': '176.10.154.199',
  }), 'direct');
  assert.equal(ip, '192.0.2.25');
  assert.equal(ELKS_IPS.has(ip), false);
});

test('an IPv4-mapped TCP peer is normalized before the provider allowlist check', () => {
  const ip = providerIp(request('::ffff:176.10.154.199'), 'direct');
  assert.equal(ip, '176.10.154.199');
  assert.equal(ELKS_IPS.has(ip), true);
});

test('equivalent IPv6 addresses match one canonical provider address', () => {
  const ip = providerIp(request('2001:09B0:0002:0902:0000:0000:0000:0199'), 'direct');
  assert.equal(ip, '2001:9b0:2:902::199');
  assert.equal(ELKS_IPS.has(ip), true);
});

test('Render mode uses its designated ingress header and never X-Forwarded-For', () => {
  const ip = providerIp(request('127.0.0.1', {
    'cf-connecting-ip': '192.0.2.25',
    'x-forwarded-for': '176.10.154.199',
  }), 'render');
  assert.equal(ip, '192.0.2.25');
  assert.equal(ELKS_IPS.has(ip), false);
  assert.equal(providerIp(request('127.0.0.1', { 'cf-connecting-ip': '176.10.154.199' }), 'render'), '176.10.154.199');
});

test('a missing Render ingress header fails closed rather than falling back to a trusted-looking peer', () => {
  assert.equal(providerIp(request('176.10.154.199', { 'x-forwarded-for': '176.10.154.199' }), 'render'), null);
  assert.equal(providerIp(request('176.10.154.199'), 'render'), null);
});

test('malformed or multiple ingress IPs cannot be accepted as a provider address', () => {
  for (const value of [undefined, null, [], ['176.10.154.199'], '176.10.154.199,192.0.2.25', ' 176.10.154.199', '176.10.154.199:443', 'not-an-ip']) {
    assert.equal(providerIp(request('127.0.0.1', { 'cf-connecting-ip': value }), 'render'), null);
  }
  assert.equal(providerIp(request(undefined), 'direct'), null);
});

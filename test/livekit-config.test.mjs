import test from 'node:test';
import assert from 'node:assert/strict';
import { isAllowedCaller, livekitEnabled, loadLivekitConfig, maskNumber } from '../lib/livekit-config.mjs';

const base = {
  LIVEKIT_URL: 'wss://example.livekit.cloud', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's',
  OPENAI_API_KEY: 'o', ALLOWED_CALLERS: '+46701234567',
};

test('livekit agent is off unless explicitly enabled', () => {
  assert.equal(livekitEnabled({}), false);
  assert.equal(livekitEnabled({ LIVEKIT_AGENT_ENABLED: 'true' }), true);
  assert.throws(() => livekitEnabled({ LIVEKIT_AGENT_ENABLED: 'yes' }));
});

test('missing credentials are named without values', () => {
  assert.throws(() => loadLivekitConfig({ ...base, LIVEKIT_API_SECRET: '' }), /LIVEKIT_API_SECRET/);
});

test('LIVEKIT_URL must be wss', () => {
  assert.throws(() => loadLivekitConfig({ ...base, LIVEKIT_URL: 'https://example.livekit.cloud' }), /wss/);
});

test('an allowlist is required so strangers cannot spend credits', () => {
  assert.throws(() => loadLivekitConfig({ ...base, ALLOWED_CALLERS: '' }), /ALLOWED_CALLERS/);
});

test('only allowlisted SIP numbers are admitted', () => {
  const { allowedCallers } = loadLivekitConfig(base);
  assert.equal(isAllowedCaller({ 'sip.phoneNumber': '+46701234567' }, allowedCallers), true);
  assert.equal(isAllowedCaller({ 'sip.phoneNumber': '+46709999999' }, allowedCallers), false);
  assert.equal(isAllowedCaller({}, allowedCallers), false);
});

test('call limit defaults to 20 minutes and is bounded', () => {
  assert.equal(loadLivekitConfig(base).maxCallSeconds, 1200);
  assert.throws(() => loadLivekitConfig({ ...base, MAX_CALL_SECONDS: '5' }));
});

test('logged numbers are masked', () => {
  assert.equal(maskNumber('+46701234567'), '***67');
});

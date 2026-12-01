import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../lib/config.mjs';

const base = {
  BRIDGE_SECRET: 'TEST_ONLY_NOT_A_REAL_SECRET_0123456789abcdef', ALLOWED_CALLERS: '+46700000001',
  ELKS_VOICE_NUMBER: '+4680000001', ELKS_WEBSOCKET_NUMBER: 'synthetic-websocket-number',
};

test('PHONE_INTERRUPTS=on enables normal dialogue with barge-in', () => {
  assert.equal(loadConfig({ ...base, PHONE_INTERRUPTS: 'on' }).interruptsEnabled, true);
  assert.equal(loadConfig({ ...base, PHONE_INTERRUPTS: ' on ' }).interruptsEnabled, true);
});

test('an invalid PHONE_INTERRUPTS value stops startup', () => {
  assert.throws(() => loadConfig({ ...base, PHONE_INTERRUPTS: 'ja' }));
});

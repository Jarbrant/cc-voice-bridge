import test from 'node:test';
import assert from 'node:assert/strict';
import { agentHeapMb, noiseCancellationEnabled } from '../lib/nc.mjs';
test('noise cancellation is off unless explicitly enabled', () => {
  assert.equal(noiseCancellationEnabled({}), false);
  assert.equal(noiseCancellationEnabled({ LIVEKIT_NOISE_CANCELLATION: 'true' }), true);
  assert.throws(() => noiseCancellationEnabled({ LIVEKIT_NOISE_CANCELLATION: 'ja' }));
});
test('agent heap defaults to 192 MB and is bounded', () => {
  assert.equal(agentHeapMb({}), 192);
  assert.equal(agentHeapMb({ LIVEKIT_AGENT_HEAP_MB: '256' }), 256);
  assert.throws(() => agentHeapMb({ LIVEKIT_AGENT_HEAP_MB: '10' }));
  assert.throws(() => agentHeapMb({ LIVEKIT_AGENT_HEAP_MB: 'abc' }));
});

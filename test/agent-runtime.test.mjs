import assert from 'node:assert/strict';
import test from 'node:test';
import { idleJobProcesses, memorySnapshot } from '../lib/agent-runtime.mjs';

test('Low-memory plan defaults to no prewarmed LiveKit job process', () => {
  assert.equal(idleJobProcesses({}), 0);
  assert.equal(idleJobProcesses({ LIVEKIT_IDLE_PROCESSES: '0' }), 0);
  assert.equal(idleJobProcesses({ LIVEKIT_IDLE_PROCESSES: '1' }), 1);
});

test('Reject invalid idle-process configuration', () => {
  for (const value of ['2', '-1', 'true', 'garbage', '']) {
    assert.throws(() => idleJobProcesses({ LIVEKIT_IDLE_PROCESSES: value }), /LIVEKIT_IDLE_PROCESSES/);
  }
});

test('Memory diagnostics contain only bounded process metrics', () => {
  const metrics = memorySnapshot();
  assert.deepEqual(Object.keys(metrics), ['pid', 'rss_mb', 'heap_used_mb', 'external_mb']);
  for (const metric of Object.values(metrics)) {
    assert.equal(Number.isSafeInteger(metric), true);
    assert.ok(metric >= 0);
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { idleJobProcesses, memorySnapshot } from '../lib/agent-runtime.mjs';
import { ServerOptions } from '@livekit/agents';

test('Low-memory plan limits LiveKit to one warm job process', () => {
  assert.equal(idleJobProcesses({}), 1);
  assert.equal(idleJobProcesses({ LIVEKIT_IDLE_PROCESSES: '1' }), 1);
  const opts = new ServerOptions({ agent: 'agent.mjs', production: true, numIdleProcesses: idleJobProcesses({}) });
  assert.equal(opts.numIdleProcesses, 1);
});

test('LiveKit 1.11.0 does not honor explicit zero in production', () => {
  const fallback = new ServerOptions({ agent: 'agent.mjs', production: true });
  const zero = new ServerOptions({ agent: 'agent.mjs', production: true, numIdleProcesses: 0 });
  assert.equal(zero.numIdleProcesses, fallback.numIdleProcesses);
});

test('Reject invalid idle-process configuration', () => {
  for (const value of ['0', '2', '-1', 'true', 'garbage', '']) {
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

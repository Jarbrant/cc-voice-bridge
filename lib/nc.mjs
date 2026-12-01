// Telephony noise cancellation loads a native ONNX model (~100+ MB per job
// process), which pushed the 512 MB Render plan over its limit. Off unless
// explicitly enabled so it can return on a larger plan without a code change.
export function noiseCancellationEnabled(env = process.env) {
  const value = (env.LIVEKIT_NOISE_CANCELLATION ?? 'false').trim();
  if (!['true', 'false'].includes(value)) throw new Error('LIVEKIT_NOISE_CANCELLATION måste vara true eller false.');
  return value === 'true';
}

// Heap cap for the agent supervisor and its job processes (forked children
// inherit execArgv). Bounded so a typo cannot disable the cap.
export function agentHeapMb(env = process.env) {
  const value = (env.LIVEKIT_AGENT_HEAP_MB ?? '192').trim();
  if (!/^\d+$/.test(value) || Number(value) < 96 || Number(value) > 1024) {
    throw new Error('LIVEKIT_AGENT_HEAP_MB måste vara ett heltal mellan 96 och 1024.');
  }
  return Number(value);
}

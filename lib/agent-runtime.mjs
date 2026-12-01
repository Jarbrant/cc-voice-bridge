// Memory-conscious LiveKit options for small Render instances.
// LiveKit Agents 1.11.0 uses `numIdleProcesses || default` in ServerOptions.
// Explicit zero is silently replaced with a production default, so use one
// warm process until a verified SDK version supports a genuine zero.
// No secret values, phone numbers, or customer data are included in diagnostics.
export function idleJobProcesses(env = process.env) {
  const value = (env.LIVEKIT_IDLE_PROCESSES ?? '1').trim();
  if (value !== '1') throw new Error('LIVEKIT_IDLE_PROCESSES måste vara 1 med installerad LiveKit SDK.');
  return Number(value);
}

export function memorySnapshot() {
  const { rss, heapUsed, external } = process.memoryUsage();
  const mb = (value) => Math.round(value / 1024 / 1024);
  return { pid: process.pid, rss_mb: mb(rss), heap_used_mb: mb(heapUsed), external_mb: mb(external) };
}

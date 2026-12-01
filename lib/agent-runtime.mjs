// Memory-conscious LiveKit defaults for small Render instances.
// No secret values, phone numbers, or customer data are included in diagnostics.
export function idleJobProcesses(env = process.env) {
  const value = (env.LIVEKIT_IDLE_PROCESSES ?? '0').trim();
  if (!/^[01]$/.test(value)) throw new Error('LIVEKIT_IDLE_PROCESSES måste vara 0 eller 1.');
  return Number(value);
}

export function memorySnapshot() {
  const { rss, heapUsed, external } = process.memoryUsage();
  const mb = (value) => Math.round(value / 1024 / 1024);
  return { pid: process.pid, rss_mb: mb(rss), heap_used_mb: mb(heapUsed), external_mb: mb(external) };
}

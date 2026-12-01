import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './lib/config.mjs';
import { createBridge } from './lib/bridge.mjs';
import { livekitEnabled, loadLivekitConfig } from './lib/livekit-config.mjs';
import { agentHeapMb } from './lib/nc.mjs';
import { memorySnapshot } from './lib/agent-runtime.mjs';

// The LiveKit agent runs as a supervised child so a crash in the media stack
// cannot take down the HTTP bridge and health check that Render watches.
// Its heap is capped; forked job processes inherit the flag via execArgv.
function startLivekitAgent() {
  let child = null, stopping = false, delay = 2_000;
  const heapMb = agentHeapMb();
  const run = () => {
    child = spawn(process.execPath, [`--max-old-space-size=${heapMb}`, fileURLToPath(new URL('./agent.mjs', import.meta.url)), 'start'], { stdio: 'inherit', env: process.env });
    const startedAt = Date.now();
    console.log(JSON.stringify({ event: 'lk_agent_started', heap_mb: heapMb, ...memorySnapshot() }));
    child.on('error', (error) => {
      console.error(JSON.stringify({ event: 'lk_agent_spawn_error', type: error?.code || error?.name || 'unknown' }));
    });
    child.on('exit', (code, signal) => {
      console.log(JSON.stringify({ event: 'lk_agent_exited', code, signal, ...memorySnapshot() }));
      if (stopping) return;
      delay = Date.now() - startedAt > 60_000 ? 2_000 : Math.min(delay * 2, 60_000);
      setTimeout(run, delay);
    });
  };
  run();
  return () => { stopping = true; child?.kill('SIGTERM'); };
}

try {
  const config = loadConfig();
  let stopAgent = () => {};
  if (livekitEnabled()) {
    loadLivekitConfig(); // Fail fast on missing settings, before spawning.
    agentHeapMb();
    stopAgent = startLivekitAgent();
  }
  const bridge = createBridge(config);
  const host = config.proxyMode === 'render' ? '0.0.0.0' : '127.0.0.1';
  bridge.server.listen(config.port, host, () => {
    console.log(JSON.stringify({ event: 'server_started', port: config.port, pilot_enabled: config.enabled, livekit_agent: livekitEnabled() }));
  });
  bridge.server.on('error', () => {
    console.error(JSON.stringify({ event: 'server_error' }));
    process.exitCode = 1;
    stopAgent();
    void bridge.close();
  });
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
      console.log(JSON.stringify({ event: 'shutdown_started' }));
      stopAgent();
      void bridge.close({ graceMs: 25_000 });
    });
  }
} catch (error) {
  // Configuration errors contain field names, never their values or API responses.
  console.error(JSON.stringify({ event: 'configuration_error', message: error.message }));
  process.exitCode = 1;
}

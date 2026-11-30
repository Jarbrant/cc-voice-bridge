import { loadConfig } from './lib/config.mjs';
import { createBridge } from './lib/bridge.mjs';

try {
  const config = loadConfig();
  const bridge = createBridge(config);
  const host = config.proxyMode === 'render' ? '0.0.0.0' : '127.0.0.1';
  bridge.server.listen(config.port, host, () => {
    console.log(JSON.stringify({ event: 'server_started', port: config.port, pilot_enabled: config.enabled }));
  });
  bridge.server.on('error', () => {
    console.error(JSON.stringify({ event: 'server_error' }));
    process.exitCode = 1;
    void bridge.close();
  });
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
      console.log(JSON.stringify({ event: 'shutdown_started' }));
      void bridge.close({ graceMs: 25_000 });
    });
  }
} catch (error) {
  // Configuration errors contain field names, never their values or API responses.
  console.error(JSON.stringify({ event: 'configuration_error', message: error.message }));
  process.exitCode = 1;
}

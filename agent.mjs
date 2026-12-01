import { fileURLToPath } from 'node:url';
import { ServerOptions, cli, defineAgent, voice } from '@livekit/agents';
import * as openai from '@livekit/agents-plugin-openai';
import { AGENT_NAME, GREETING, INSTRUCTIONS, isAllowedCaller, loadLivekitConfig, maskNumber } from './lib/livekit-config.mjs';
import { noiseCancellationEnabled } from './lib/nc.mjs';

const log = (event, fields = {}) => console.log(JSON.stringify({ event, ...fields }));

// Loaded only when enabled: the native model alone can exceed a 512 MB plan.
async function inputOptions() {
  if (!noiseCancellationEnabled()) return {};
  const { TelephonyBackgroundVoiceCancellation } = await import('@livekit/noise-cancellation-node');
  return { noiseCancellation: TelephonyBackgroundVoiceCancellation() };
}

export default defineAgent({
  entry: async (ctx) => {
    const config = loadLivekitConfig();
    await ctx.connect();
    const caller = await ctx.waitForParticipant();
    const number = caller.attributes?.['sip.phoneNumber'];
    if (!isAllowedCaller(caller.attributes, config.allowedCallers)) {
      log('lk_call_rejected', { caller: maskNumber(number) });
      await ctx.deleteRoom();
      return;
    }
    const startedAt = Date.now();
    log('lk_call_admitted', { caller: maskNumber(number), noise_cancellation: noiseCancellationEnabled() });

    const session = new voice.AgentSession({
      llm: new openai.realtime.RealtimeModel({
        model: config.model,
        voice: config.voice,
        apiKey: process.env.OPENAI_API_KEY,
        // Semantic turn detection waits for a finished thought instead of a
        // fixed silence, so slow speakers are not cut off by line noise.
        turnDetection: { type: 'semantic_vad', eagerness: 'low', create_response: true, interrupt_response: true },
      }),
    });

    const limit = setTimeout(() => {
      log('lk_call_limit_reached', { max_seconds: config.maxCallSeconds });
      void ctx.deleteRoom();
    }, config.maxCallSeconds * 1000);
    ctx.addShutdownCallback(async () => {
      clearTimeout(limit);
      log('lk_call_ended', { duration_ms: Date.now() - startedAt });
    });
    session.on('error', (e) => log('lk_session_error', { type: e?.error?.constructor?.name ?? 'unknown' }));

    await session.start({
      agent: new voice.Agent({ instructions: INSTRUCTIONS }),
      room: ctx.room,
      inputOptions: await inputOptions(),
    });
    session.generateReply({ instructions: GREETING });
  },
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  cli.runApp(new ServerOptions({
    agent: fileURLToPath(import.meta.url),
    agentName: AGENT_NAME,
    // One warm job process (one call at a time) so calls start without a cold
    // fork; the worker's health server stays off the bridge's public port.
    numIdleProcesses: 1,
    host: '127.0.0.1',
    port: Number(process.env.LIVEKIT_AGENT_PORT || 8081),
  }));
}

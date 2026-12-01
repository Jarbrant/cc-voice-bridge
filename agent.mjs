import { fileURLToPath } from 'node:url';
import { ServerOptions, cli, defineAgent, voice } from '@livekit/agents';
import * as openai from '@livekit/agents-plugin-openai';
import { AGENT_NAME, GREETING, INSTRUCTIONS, isAllowedCaller, loadLivekitConfig, maskNumber } from './lib/livekit-config.mjs';
import { noiseCancellationEnabled } from './lib/nc.mjs';
import { idleJobProcesses, memorySnapshot } from './lib/agent-runtime.mjs';

const log = (event, fields = {}) => console.log(JSON.stringify({ event, ...fields }));
const errorType = (error) => error?.constructor?.name || 'unknown';

// Loaded only when enabled: the native model alone can exceed a 512 MB plan.
async function inputOptions() {
  if (!noiseCancellationEnabled()) return {};
  const { TelephonyBackgroundVoiceCancellation } = await import('@livekit/noise-cancellation-node');
  return { noiseCancellation: TelephonyBackgroundVoiceCancellation() };
}

export default defineAgent({
  entry: async (ctx) => {
    log('lk_job_entry_started', memorySnapshot());
    try {
    const config = loadLivekitConfig();
    await ctx.connect();
    log('lk_room_connected');
    const caller = await ctx.waitForParticipant();
    log('lk_participant_found', { kind: caller.kind });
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
    session.on('error', (e) => log('lk_session_error', { type: errorType(e?.error), code: typeof e?.error?.code === 'string' ? e.error.code.slice(0, 60) : undefined }));

    log('lk_session_starting');
    await session.start({
      agent: new voice.Agent({ instructions: INSTRUCTIONS }),
      room: ctx.room,
      inputOptions: await inputOptions(),
    });
    log('lk_session_started');
    session.generateReply({ instructions: GREETING });
    log('lk_greeting_requested');
    } catch (error) {
      log('lk_job_entry_error', { type: errorType(error), code: typeof error?.code === 'string' ? error.code.slice(0, 60) : undefined });
      throw error;
    }
  },
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  cli.runApp(new ServerOptions({
    agent: fileURLToPath(import.meta.url),
    agentName: AGENT_NAME,
    // LiveKit 1.11.0 substitutes its default for explicit zero. Keep exactly
    // one warm job process; this does not itself limit active call concurrency.
    numIdleProcesses: idleJobProcesses(),
    // Log whether LiveKit has actually assigned a job, not just offered it.
    requestFunc: async (job) => {
      log('lk_job_offer_received');
      try {
        await job.accept();
        log('lk_job_accepted', memorySnapshot());
      } catch (error) {
        log('lk_job_accept_error', { type: errorType(error) });
        throw error;
      }
    },
    host: '127.0.0.1',
    port: Number(process.env.LIVEKIT_AGENT_PORT || 8081),
  }));
}

import { fileURLToPath } from 'node:url';
import { ServerOptions, cli, defineAgent, voice } from '@livekit/agents';
import * as openai from '@livekit/agents-plugin-openai';
import { TelephonyBackgroundVoiceCancellation } from '@livekit/noise-cancellation-node';
import { AGENT_NAME, GREETING, INSTRUCTIONS, isAllowedCaller, loadLivekitConfig, maskNumber } from './lib/livekit-config.mjs';

const log = (event, fields = {}) => console.log(JSON.stringify({ event, ...fields }));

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
    log('lk_call_admitted', { caller: maskNumber(number) });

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
      inputOptions: { noiseCancellation: TelephonyBackgroundVoiceCancellation() },
    });
    session.generateReply({ instructions: GREETING });
  },
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  cli.runApp(new ServerOptions({
    agent: fileURLToPath(import.meta.url),
    agentName: AGENT_NAME,
    // Render Free has 512 MB; keep one warm job process and the worker's
    // health server off the public port, which the bridge already owns.
    numIdleProcesses: 1,
    host: '127.0.0.1',
    port: Number(process.env.LIVEKIT_AGENT_PORT || 8081),
  }));
}

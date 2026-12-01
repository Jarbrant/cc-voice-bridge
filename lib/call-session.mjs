import { createHmac, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { WebSocket } from 'ws';

// The provider's untrusted explanatory text and caller metadata are never logged.
export function safeProviderReason(reason) {
  const known = new Set(['hangup', 'error', 'timeout', 'busy', 'rejected', 'cancelled', 'completed', 'normal', 'done']);
  return typeof reason === 'string' && known.has(reason) ? reason : 'other';
}

// Finite diagnostic categories only. Never copy raw 46elks error text into logs.
export function classifyProviderError(message) {
  if (typeof message !== 'string' || message.length > 2048) return 'unspecified';
  const value = message.toLowerCase();
  if (/codec|audio format|unsupported format|\bulaw\b|\balaw\b|\bpcmu\b|\bpcma\b/.test(value)) return 'audio_format';
  if (/base64|decode|malformed audio|invalid audio|audio payload|audio data/.test(value)) return 'audio_payload';
  if (/invalid message|unexpected message|unknown message|invalid json|protocol|missing field/.test(value)) return 'protocol';
  if (/buffer|queue|overflow/.test(value)) return 'buffer';
  if (/connection|network|websocket|socket/.test(value)) return 'transport';
  if (/timeout|timed out/.test(value)) return 'timeout';
  return 'unspecified';
}

// Swedish/European telephony is G.711 A-law; using it end to end avoids a
// mu-law -> A-law transcode in the operator network.
export const ELKS_FORMAT = 'alaw';
export const AI_FORMAT = 'audio/pcma';
export const SILENCE_BYTE = 0xd5; // G.711 A-law silence.
const PLAYBACK_LEAD_MS = 300;
const PROBE_SILENCE = Buffer.alloc(16000, SILENCE_BYTE).toString('base64'); // 2 seconds of G.711 A-law silence.
const PACED_PROBE_FRAME = Buffer.alloc(800, SILENCE_BYTE).toString('base64'); // 100 ms of silence at 8 kHz.
const INSTRUCTIONS = `Du är en svensk AI-röst i ett internt ljudprov för CateringCare.
Tala lugnt och tydligt på svenska, med korta svar och en fråga i taget. Låt personen tänka färdigt.
Du har ingen tillgång till kunduppgifter, menyer, beställningar, fakturor eller ärendesystem.
Be inte om personnummer, BankID eller andra känsliga uppgifter. Påstå aldrig att något har registrerats eller ändrats.
Förklara vid sådana frågor att detta är ett ljudprov och att de vanliga kundfunktionerna ännu inte är anslutna.
Hjälp testaren bedöma ljud, svarstider, pauser och att det går att avbryta dig.`;

function audioBytes(data, limit) {
  if (typeof data !== 'string' || !data.length || data.length > Math.ceil(limit / 3) * 4 || data.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return null;
  const bytes = Buffer.from(data, 'base64');
  return bytes.length && bytes.length <= limit && bytes.toString('base64') === data ? bytes : null;
}

export function realtimeConfiguration(config) {
  return {
    type: 'session.update',
    session: {
      type: 'realtime', instructions: INSTRUCTIONS, output_modalities: ['audio'],
      max_output_tokens: 384, tools: [],
      audio: {
        // Trial configuration: intermediate VAD threshold without input noise
        // reduction. Without telephony echo cancellation, interruptions are off
        // by default so echo and line noise cannot silence the AI mid-sentence.
        input: { format: { type: AI_FORMAT }, turn_detection: {
          type: 'server_vad', threshold: 0.28, prefix_padding_ms: 500,
          silence_duration_ms: 450, create_response: true,
          interrupt_response: config.interruptsEnabled === true,
        } },
        output: { format: { type: AI_FORMAT }, voice: config.voice },
      },
    },
  };
}

export class VoiceCall {
  constructor(elks, config, { connectAI, admit, onDone, log }) {
    this.elks = elks;
    this.config = config;
    this.connectAI = connectAI;
    this.admit = admit;
    this.onDone = onDone;
    this.log = (event, fields = {}) => log({ event, session: this.id, ...fields });
    this.id = randomUUID(); // Only this locally generated id is logged.
    this.startedAt = performance.now();
    this.stats = { input_packets: 0, output_packets: 0, output_bytes: 0, interruptions: 0 };
    this.firstInputLogged = false;
    this.firstOutputLogged = false;
    this.providerEndReason = 'not_received';
    this.providerErrorCategory = 'none';
    this.probeStarted = false;
    this.probeAcknowledged = false;
    this.probeFrameCount = 0;
    this.probeNextFrameAt = 0;
    this.probeSyncSent = false;
    this.finished = false;
    this.released = false;
    this.hello = false;
    this.ready = false;
    this.ai = null;
    this.input = [];
    this.inputBytes = 0;
    this.output = null;
    this.queue = [];
    this.queuedBytes = 0;
    this.nextAudioAt = 0;
    this.activeResponse = null;
    this.greetingGuardUntil = 0;
    this.greetingResponse = null;
    this.blockedResponses = new Set();
    this.pendingSync = null;
    this.syncDisabled = false;
    this.needsSending = false;
    this.lastAudioSentAt = null;
    this.syncSentCount = 0;
    this.alive = new Map();
    this.timers = new Set();
    this.helloTimer = this.timer(() => this.finish('hello_timeout'), config.helloTimeoutMs);
    this.timer(() => this.finish('duration_limit'), config.maxCallMs);
    this.pumpTimer = setInterval(() => this.pump(), 20);
    this.heartbeatTimer = setInterval(() => this.heartbeat(), 20_000);
    this.watch(elks, 'phone');
    elks.on('message', (data, binary) => this.onElks(data, binary));
  }

  timer(fn, ms) {
    const timer = setTimeout(() => { this.timers.delete(timer); fn(); }, ms);
    this.timers.add(timer);
    return timer;
  }

  watch(socket, side) {
    this.alive.set(socket, true);
    socket.on('pong', () => this.alive.set(socket, true));
    socket.on('error', () => this.finish(`${side}_transport_error`));
    socket.on('close', code => {
      // WebSocket close codes are numeric; never log peer-provided close reason text.
      if (!this.finished) this.log('transport_closed', { side, code: Number.isInteger(code) ? code : 0 });
      this.finish(`${side}_closed`);
      this.releaseIfClosed();
    });
  }

  send(socket, event) {
    if (this.finished || !socket || socket.readyState !== WebSocket.OPEN) return false;
    const payload = JSON.stringify(event);
    if (socket.bufferedAmount + Buffer.byteLength(payload) > this.config.maxBufferedBytes) {
      this.finish('backpressure');
      return false;
    }
    try {
      socket.send(payload, error => { if (error) this.finish('send_failed'); });
      return true;
    } catch {
      this.finish('send_failed');
      return false;
    }
  }

  parse(data, binary, side) {
    if (binary) { this.finish(`${side}_binary_message`); return null; }
    try {
      const event = JSON.parse(data.toString());
      if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error();
      return event;
    } catch {
      this.finish(`${side}_invalid_json`);
      return null;
    }
  }

  onElks(data, binary) {
    if (this.finished) {
      // A requested bye is acknowledged by 46elks before we close its WebSocket.
      try {
        if (!binary && JSON.parse(data.toString()).t === 'bye' && this.elks.readyState === WebSocket.OPEN) this.elks.close(1000, 'Call ended');
      } catch { /* No remote payload is logged. The close watchdog remains active. */ }
      return;
    }
    const message = this.parse(data, binary, 'phone');
    if (!message) return;
    if (!this.hello) {
      if (message.t !== 'hello' || typeof message.callid !== 'string' || !/^c[A-Za-z0-9_-]{3,127}$/.test(message.callid) || !this.config.allowedCallers.has(message.from) || typeof message.to !== 'string' || message.to.length > 128) {
        this.finish('invalid_hello');
        return;
      }
      // Provider IP + account-specific URL were authenticated before this socket opened.
      // A-number is only a pilot allowlist, NOT customer authentication.
      if (!this.admit(message.callid)) { this.finish('admission_denied'); return; }
      this.hello = true;
      clearTimeout(this.helloTimer);
      this.timers.delete(this.helloTimer);
      this.log('call_admitted');
      if (this.config.audioProbeMode === 'silence' || this.config.audioProbeMode === 'paced_silence') {
        // Internal-only transport probes: no caller audio is forwarded and no AI socket is opened.
        this.probeStarted = true;
        this.log('transport_probe_started', {
          mode: this.config.audioProbeMode, format: ELKS_FORMAT, duration_ms: 2000,
          frame_bytes: this.config.audioProbeMode === 'paced_silence' ? 800 : 16000,
          ai_connected: false,
        });
        if (!this.send(this.elks, { t: 'sending', format: ELKS_FORMAT })) return;
        if (this.config.audioProbeMode === 'silence') {
          if (!this.send(this.elks, { t: 'audio', data: PROBE_SILENCE })) return;
          this.stats.output_packets = 1;
          this.stats.output_bytes = 16000;
          if (!this.send(this.elks, { t: 'sync' })) return;
          this.probeSyncSent = true;
        } else {
          // Each frame represents 100 ms, and there is no catch-up burst after timer delays.
          this.probeNextFrameAt = performance.now();
        }
        this.timer(() => {
          if (!this.finished && !this.probeAcknowledged) {
            this.log('transport_probe_no_ack', { mode: this.config.audioProbeMode, frames_sent: this.probeFrameCount });
            this.finish('probe_timeout');
          }
        }, this.config.audioProbeMode === 'paced_silence' ? 12_000 : 8_000);
        return;
      }
      this.send(this.elks, { t: 'listening', format: ELKS_FORMAT });
      this.send(this.elks, { t: 'sending', format: ELKS_FORMAT });
      if (this.finished) return;
      const safetyId = createHmac('sha256', this.config.secret).update(`pilot-caller:${message.from}`).digest('hex');
      try {
        this.ai = this.connectAI(safetyId);
        this.watch(this.ai, 'ai');
        this.ai.on('message', (payload, isBinary) => this.onAI(payload, isBinary));
        this.aiTimer = this.timer(() => this.finish('ai_start_timeout'), this.config.aiTimeoutMs);
      } catch {
        this.finish('ai_connect_failed');
      }
      return;
    }
    switch (message.t) {
      case 'hello': this.finish('duplicate_hello'); break;
      case 'bye':
        this.providerEndReason = safeProviderReason(message.reason);
        this.providerErrorCategory = this.providerEndReason === 'error' ? classifyProviderError(message.message) : 'none';
        const now = performance.now();
        this.log('provider_bye', {
          reason: this.providerEndReason, error_category: this.providerErrorCategory,
          elapsed_ms: Math.round(now - this.startedAt),
          ms_since_last_frame: this.lastAudioSentAt === null ? null : Math.round(now - this.lastAudioSentAt),
          pending_sync: Boolean(this.pendingSync), sync_sent_count: this.syncSentCount,
          queued_bytes: this.queuedBytes,
        });
        this.finish(this.providerEndReason === 'error' ? 'provider_error' : 'caller_ended');
        break;
      case 'sync':
        if (this.probeStarted) {
          if (this.probeSyncSent && !this.probeAcknowledged) {
            this.probeAcknowledged = true;
            this.log('transport_probe_playback_ack', { bytes: this.stats.output_bytes, ai_connected: false });
            // Wait for provider's final bye before disconnecting as documented.
            this.send(this.elks, { t: 'bye' });
          }
        } else this.acknowledgePlayback();
        break;
      case 'audio': {
        if (this.probeStarted) { this.finish('unexpected_probe_audio'); return; }
        const bytes = audioBytes(message.data, 40_000);
        if (!bytes) { this.finish('invalid_input_audio'); return; }
        this.stats.input_packets++;
        if (!this.firstInputLogged) {
          this.firstInputLogged = true;
          this.log('input_audio_started', { elapsed_ms: Math.round(performance.now() - this.startedAt) });
        }
        if (this.ready) {
          if (this.greetingGuardActive()) break;
          // Half-duplex: while the AI is still playing, its own echo must not
          // reach VAD and start an overlapping reply.
          if (!this.config.interruptsEnabled && this.aiSpeaking()) break;
          this.send(this.ai, { type: 'input_audio_buffer.append', audio: message.data });
        } else {
          this.inputBytes += bytes.length;
          if (this.inputBytes > 40_000 || this.input.length >= 500) { this.finish('input_queue_limit'); return; }
          this.input.push(message.data);
        }
        break;
      }
      default: this.finish('unexpected_phone_message');
    }
  }

  onAI(data, binary) {
    if (this.finished) return;
    const event = this.parse(data, binary, 'ai');
    if (!event) return;
    if (event.type === 'error') {
      // Provider errors may echo credentials or caller text. Only exact known
      // diagnostic values can enter logs; never copy message or event IDs.
      const codes = new Set(['unknown_parameter', 'invalid_value', 'invalid_type', 'missing_required_parameter', 'invalid_request_error', 'model_not_found', 'insufficient_quota', 'rate_limit_exceeded', 'unsupported_value']);
      const types = new Set(['invalid_request_error', 'authentication_error', 'permission_error', 'rate_limit_error', 'server_error']);
      const params = new Set(['model', 'session.reasoning', 'session.reasoning.effort', 'session.audio.input.format', 'session.audio.output.format', 'session.audio.output.voice']);
      this.log('ai_api_error', {
        code: codes.has(event.error?.code) ? event.error.code : 'other',
        type: types.has(event.error?.type) ? event.error.type : 'other',
        param: params.has(event.error?.param) ? event.error.param : 'other',
        stage: this.ready ? 'conversation' : 'startup',
      });
      this.finish('ai_api_error');
      return;
    }
    if (event.type === 'session.created') {
      if (this.configurationSent) { this.finish('duplicate_ai_session'); return; }
      this.configurationSent = true;
      this.send(this.ai, realtimeConfiguration(this.config));
      return;
    }
    if (event.type === 'session.updated') {
      if (this.ready || !this.configurationSent) { this.finish('unexpected_ai_configuration'); return; }
      const audio = event.session?.audio;
      if (audio?.input?.format?.type !== AI_FORMAT || audio?.output?.format?.type !== AI_FORMAT || audio.output.voice !== this.config.voice || audio.input.turn_detection?.interrupt_response !== (this.config.interruptsEnabled === true) || audio.input.turn_detection?.create_response !== true) {
        this.finish('incompatible_ai_configuration');
        return;
      }
      this.ready = true;
      clearTimeout(this.aiTimer);
      this.timers.delete(this.aiTimer);
      this.log('audio_ready', { startup_ms: Math.round(performance.now() - this.startedAt) });
      const delayMs = this.config.greetingDelayMs ?? 0;
      const guardMs = this.config.greetingGuardMs ?? 0;
      if (guardMs > 0) {
        // Startup noise is discarded: forwarding it let VAD erase the greeting unheard.
        this.greetingGuardUntil = performance.now() + delayMs + guardMs;
        this.log('greeting_guard_started', { max_ms: guardMs });
      } else {
        for (const audio of this.input) this.send(this.ai, { type: 'input_audio_buffer.append', audio });
      }
      this.input = [];
      this.inputBytes = 0;
      const greet = () => {
        if (this.finished) return;
        this.send(this.ai, { type: 'response.create', response: {
          instructions: 'Hälsa kort på svenska: Hej! Du har kommit till CateringCares interna AI-ljudprov. Hör du mig bra?',
        } });
      };
      if (delayMs > 0) this.timer(greet, delayMs);
      else greet();
      return;
    }
    if (!this.ready) return;
    switch (event.type) {
      case 'input_audio_buffer.speech_started':
        // VAD alone is not proof that the AI is playing speech. A stray click,
        // comfort noise, or early caller greeting must not interrupt an empty
        // 46elks playback queue.
        if (this.greetingGuardActive()) {
          this.log('greeting_interrupt_ignored');
        } else if (!this.config.interruptsEnabled) {
          this.log(this.aiSpeaking() ? 'caller_speech_ignored' : 'speech_detected_without_playback');
        } else if (this.output && !this.fullyPlayed() && (this.output.sent > 0 || this.queuedBytes > 0)) {
          this.interruptOutput();
        } else {
          this.log('speech_detected_without_playback');
        }
        break;
      case 'response.created': {
        const id = event.response?.id;
        if (typeof id !== 'string' || !id || id.length > 128) { this.finish('invalid_response'); return; }
        if (this.greetingGuardUntil && !this.greetingResponse) this.greetingResponse = id;
        if (this.config.interruptsEnabled && this.output && this.output.responseId !== id && !this.fullyPlayed()) this.interruptOutput();
        this.activeResponse = id;
        break;
      }
      case 'response.output_audio.delta':
        this.enqueueOutput(event);
        break;
      case 'response.output_audio.done':
        if (this.output?.responseId === event.response_id) { this.output.done = true; this.requestSync(); }
        break;
      case 'response.done':
        if (event.response?.status === 'failed') { this.finish('ai_response_failed'); return; }
        if (this.output?.responseId === event.response?.id) {
          this.output.done = true;
          this.requestSync();
        }
        break;
      // Transcript and tool events are deliberately neither stored nor logged.
    }
  }

  // 46elks advises against sync for live AI audio, so playback is estimated
  // from the continuous sample clock: bytes sent minus what is still ahead.
  playedBytes(now = performance.now()) {
    if (!this.output) return 0;
    const ahead = Math.max(0, this.nextAudioAt - now) * 8;
    return Math.max(0, Math.floor(this.output.sent - ahead));
  }

  fullyPlayed() {
    return this.output && this.output.done && this.queuedBytes === 0 && performance.now() >= this.nextAudioAt;
  }

  enqueueOutput(event) {
    if (this.blockedResponses.has(event.response_id) || event.response_id !== this.activeResponse) return;
    const bytes = audioBytes(event.delta, 192 * 1024);
    if (!bytes || typeof event.item_id !== 'string' || event.item_id.length > 128 || !Number.isInteger(event.content_index) || event.content_index < 0) {
      this.finish('invalid_output_audio');
      return;
    }
    if (!this.firstOutputLogged) {
      this.firstOutputLogged = true;
      this.log('ai_first_audio', { elapsed_ms: Math.round(performance.now() - this.startedAt) });
    }
    if (!this.output || this.output.responseId !== event.response_id) {
      this.output = { responseId: event.response_id, itemId: event.item_id, contentIndex: event.content_index, generated: 0, sent: 0, acked: 0, done: false };
      // As in 46elks' OpenAI example: announce the format before every new reply.
      this.needsSending = true;
    }
    if (this.output.itemId !== event.item_id || this.output.contentIndex !== event.content_index) {
      // A reply may carry audio in a further item/part. Continue the same stream;
      // only playback accounting (used for truncation) restarts for the new part.
      this.output = { ...this.output, itemId: event.item_id, contentIndex: event.content_index, sent: 0, acked: 0, done: false };
      this.log('output_part_changed');
    }
    this.output.generated += bytes.length;
    this.queuedBytes += bytes.length;
    if (this.queuedBytes > this.config.maxOutputBytes || this.queue.length >= 500) { this.finish('output_queue_limit'); return; }
    this.queue.push(bytes);
    this.pump();
  }

  aiSpeaking() {
    return Boolean(this.output && !this.fullyPlayed() && (this.output.sent > 0 || this.queuedBytes > 0));
  }

  greetingGuardActive(now = performance.now()) {
    if (!this.greetingGuardUntil) return false;
    const played = this.greetingResponse && this.output?.responseId === this.greetingResponse && this.fullyPlayed();
    if (now < this.greetingGuardUntil && !played) return true;
    this.greetingGuardUntil = 0;
    // Discard anything VAD may hold from before the guard; the caller starts fresh.
    this.send(this.ai, { type: 'input_audio_buffer.clear' });
    this.log('greeting_guard_ended', { elapsed_ms: Math.round(now - this.startedAt), greeting_played: Boolean(played) });
    return false;
  }

  pump() {
    if (this.finished) return;
    const now = performance.now();
    this.greetingGuardActive(now);
    if (this.probeStarted) {
      this.pumpProbe(now);
      return;
    }
    if (this.pendingSync && now >= this.pendingSync.deadline) {
      // Sync has no id. After timeout, a late ack cannot safely be assigned to any new checkpoint.
      this.pendingSync = null;
      this.syncDisabled = true;
      this.log('playback_tracking_disabled');
    }
    // Keep up to PLAYBACK_LEAD_MS of audio queued at 46elks so event-loop and
    // network jitter on the host never starves the phone's playout buffer.
    if (!this.output || !this.queuedBytes || now < this.nextAudioAt - PLAYBACK_LEAD_MS) return;
    const size = Math.min(800, this.queuedBytes); // 100 ms of 8 kHz G.711 A-law.
    const frame = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const chunk = this.queue[0];
      const take = Math.min(chunk.length, size - offset);
      chunk.copy(frame, offset, 0, take);
      offset += take;
      if (take === chunk.length) this.queue.shift();
      else this.queue[0] = chunk.subarray(take);
    }
    this.queuedBytes -= size;
    if (this.needsSending) {
      if (!this.send(this.elks, { t: 'sending', format: ELKS_FORMAT })) return;
      this.needsSending = false;
    }
    if (!this.send(this.elks, { t: 'audio', data: frame.toString('base64') })) return;
    this.stats.output_packets++;
    this.stats.output_bytes += size;
    this.output.sent += size;
    this.lastAudioSentAt = now;
    // Advance a continuous sample clock; resetting to now on every timer tick
    // would accumulate scheduler jitter and gradually slow the spoken audio.
    const scheduledAt = this.nextAudioAt && now - this.nextAudioAt < 150 ? Math.max(this.nextAudioAt, now - PLAYBACK_LEAD_MS) : now;
    this.nextAudioAt = scheduledAt + size / 8;
    this.requestSync();
  }

  pumpProbe(now) {
    if (this.config.audioProbeMode !== 'paced_silence' || this.probeAcknowledged || this.probeSyncSent) return;
    if (now < this.probeNextFrameAt) return;
    if (this.probeFrameCount < 20) {
      if (!this.send(this.elks, { t: 'audio', data: PACED_PROBE_FRAME })) return;
      this.probeFrameCount++;
      this.stats.output_packets++;
      this.stats.output_bytes += 800;
      // Do not catch up by transmitting bursts after a slow event-loop tick.
      this.probeNextFrameAt = now + 100;
    }
    if (this.probeFrameCount === 20 && !this.probeSyncSent) {
      if (!this.send(this.elks, { t: 'sync' })) return;
      this.probeSyncSent = true;
      this.log('transport_probe_frames_sent', { frames: 20, bytes: 16000, frame_duration_ms: 100 });
    }
  }

  requestSync() {
    // Normal calls never send sync: 46elks buffers live AI audio itself, and a
    // checkpoint between replies coincided with provider buffer errors.
    if (!this.config.playbackSync) return;
    if (this.finished || this.syncDisabled || this.pendingSync || !this.output) return;
    // Do not insert playback checkpoints in an active audio stream.
    if (!this.output.done || this.queuedBytes !== 0 || this.output.sent <= this.output.acked) return;
    const marker = { output: this.output, bytes: this.output.sent, invalidated: false, deadline: performance.now() + 5000 };
    this.pendingSync = marker;
    if (this.send(this.elks, { t: 'sync' })) {
      this.syncSentCount++;
      this.log('playback_sync_sent', { bytes: marker.bytes, elapsed_ms: Math.round(performance.now() - this.startedAt) });
    } else {
      this.pendingSync = null;
    }
  }

  acknowledgePlayback() {
    const marker = this.pendingSync;
    if (!marker || this.syncDisabled) return;
    this.pendingSync = null;
    if (!marker.invalidated && marker.output === this.output) {
      this.output.acked = Math.max(this.output.acked, marker.bytes);
      this.log('playback_sync_ack', { bytes: marker.bytes, elapsed_ms: Math.round(performance.now() - this.startedAt) });
    }
    this.requestSync();
  }

  interruptOutput() {
    if (this.activeResponse) {
      this.blockedResponses.add(this.activeResponse);
      if (this.blockedResponses.size > 128) this.blockedResponses.delete(this.blockedResponses.values().next().value);
    }
    if (this.pendingSync) this.pendingSync.invalidated = true;
    this.send(this.elks, { t: 'interrupt' });
    this.needsSending = true;
    if (this.output && !this.fullyPlayed()) {
      // Estimated playback from the sample clock, never generated bytes or a transcript.
      this.send(this.ai, {
        type: 'conversation.item.truncate', item_id: this.output.itemId,
        content_index: this.output.contentIndex, audio_end_ms: Math.floor(this.playedBytes() / 8),
      });
    }
    this.output = null;
    this.queue = [];
    this.queuedBytes = 0;
    this.nextAudioAt = 0;
    this.stats.interruptions++;
    this.log('caller_interrupt');
    // interrupt_response:true makes Realtime cancel generation; avoid a duplicate cancel race.
  }

  heartbeat() {
    if (this.finished) return;
    for (const socket of [this.elks, this.ai]) {
      if (!socket || socket.readyState !== WebSocket.OPEN) continue;
      if (!this.alive.get(socket)) { this.finish('heartbeat_timeout'); return; }
      this.alive.set(socket, false);
      try { socket.ping(); } catch { this.finish('heartbeat_failed'); return; }
    }
  }

  finish(reason) {
    if (this.finished) return;
    this.finished = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    clearInterval(this.pumpTimer);
    clearInterval(this.heartbeatTimer);
    this.input = [];
    this.queue = [];
    this.pendingSync = null;
    this.inputBytes = this.queuedBytes = 0;
    // Install the watchdog before any socket can synchronously emit close.
    this.closeTimer = setTimeout(() => {
      this.elks.terminate();
      this.ai?.terminate();
      this.release();
    }, this.config.closeTimeoutMs);
    // Abort even a CONNECTING AI socket. Never reconnect a paid session after hangup.
    if (this.ai && this.ai.readyState !== WebSocket.CLOSED) this.ai.terminate();
    if (this.elks.readyState === WebSocket.OPEN) {
      try {
        if (reason === 'caller_ended' || reason === 'provider_error') this.elks.close(1000, 'Call ended');
        else {
          this.elks.send(JSON.stringify({ t: 'interrupt' }));
          this.elks.send(JSON.stringify({ t: 'bye' }));
        }
      } catch { this.elks.terminate(); }
    }
    this.log('call_ended', {
      reason, provider_reason: this.providerEndReason, provider_error_category: this.providerErrorCategory,
      probe_mode: this.probeStarted ? this.config.audioProbeMode : 'off', probe_acknowledged: this.probeAcknowledged,
      sync_sent_count: this.syncSentCount,
      duration_ms: Math.round(performance.now() - this.startedAt),
      ...this.stats,
      audio_ready: this.ready,
      ai_audio_generated: this.firstOutputLogged,
    });
    this.releaseIfClosed();
  }

  releaseIfClosed() {
    if (this.finished && this.elks.readyState === WebSocket.CLOSED && (!this.ai || this.ai.readyState === WebSocket.CLOSED)) this.release();
  }

  release() {
    if (this.released) return;
    this.released = true;
    clearTimeout(this.closeTimer);
    this.onDone(this);
  }
}

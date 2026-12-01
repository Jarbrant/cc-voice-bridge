import { createHmac, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

// Verified against https://46elks.com/docs/ip-addresses on 2026-11-30.
// WebSocket calls use BOTH the webhook and SIP address lists.
export const ELKS_IPS = new Set([
  '176.10.154.199', '85.24.146.132', '185.39.146.243',
  '2001:9b0:2:902::199', '176.10.154.205', '85.24.146.136',
]);
export const E164 = /^\+[1-9]\d{6,14}$/;

export function equalSecret(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function deriveToken(secret, purpose) {
  return createHmac('sha256', secret).update(`cc-voice-bridge:v1:${purpose}`).digest('hex');
}

function integer(env, key, fallback, min, max) {
  const value = env[key] ?? String(fallback);
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
    throw new Error(`${key} måste vara ett heltal mellan ${min} och ${max}.`);
  }
  return Number(value);
}

function interruptsSetting(env) {
  const value = (env.PHONE_INTERRUPTS ?? 'off').trim();
  if (!['on', 'off'].includes(value)) throw new Error('PHONE_INTERRUPTS måste vara on eller off.');
  return value;
}

export function loadConfig(env = process.env) {
  const secret = env.BRIDGE_SECRET ?? '';
  if (secret.length < 32 || secret.length > 256 || !secret.trim() || /[\r\n]/.test(secret)) {
    throw new Error('BRIDGE_SECRET måste vara en slumpad hemlighet på 32–256 tecken.');
  }
  const audioProbeMode = env.AUDIO_PROBE_MODE ?? 'off';
  if (!['off', 'silence', 'paced_silence'].includes(audioProbeMode)) throw new Error('AUDIO_PROBE_MODE måste vara off, silence eller paced_silence.');
  const enabled = env.PILOT_ENABLED ?? 'false';
  if (!['true', 'false'].includes(enabled)) throw new Error('PILOT_ENABLED måste vara true eller false.');
  const proxyMode = env.PROXY_MODE ?? 'direct';
  if (!['direct', 'render'].includes(proxyMode)) throw new Error('PROXY_MODE måste vara direct eller render.');
  const port = integer(env, 'PORT', 3000, 1, 65535);
  const publicUrl = new URL(env.PUBLIC_BASE_URL || env.RENDER_EXTERNAL_URL || `http://localhost:${port}`);
  const localHttp = publicUrl.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(publicUrl.hostname);
  if ((publicUrl.protocol !== 'https:' && !localHttp) || publicUrl.username || publicUrl.password || publicUrl.search || publicUrl.hash || publicUrl.pathname !== '/') {
    throw new Error('PUBLIC_BASE_URL ska vara en HTTPS-adress utan sökväg eller inloggningsuppgifter.');
  }
  if (proxyMode === 'render' && publicUrl.protocol !== 'https:') {
    throw new Error('Render-läget kräver RENDER_EXTERNAL_URL eller PUBLIC_BASE_URL med HTTPS.');
  }
  const allowedCallers = new Set((env.ALLOWED_CALLERS ?? '').split(',').map(x => x.trim()).filter(Boolean));
  if (allowedCallers.size > 20 || [...allowedCallers].some(x => !E164.test(x))) {
    throw new Error('ALLOWED_CALLERS ska innehålla högst 20 telefonnummer i +46-format, separerade med kommatecken.');
  }
  const voiceNumber = env.ELKS_VOICE_NUMBER?.trim() ?? '';
  const websocketNumber = env.ELKS_WEBSOCKET_NUMBER?.trim() ?? '';
  if (voiceNumber && !E164.test(voiceNumber)) throw new Error('ELKS_VOICE_NUMBER ska vara ett telefonnummer i internationellt format.');
  // Use the exact `number` field supplied by 46elks, never its n… resource id or a URL.
  if (websocketNumber && (websocketNumber.length > 128 || /[\s/\\"<>]/.test(websocketNumber) || /^n[0-9a-f]{16,}$/i.test(websocketNumber))) {
    throw new Error('ELKS_WEBSOCKET_NUMBER ska vara WebSocket-numrets number-värde, inte dess id eller URL.');
  }
  const model = env.OPENAI_MODEL || 'gpt-realtime-2.1';
  const voice = env.OPENAI_VOICE || 'marin';
  if (!/^[\w.-]{1,80}$/.test(model) || !/^[a-z]{1,30}$/.test(voice)) throw new Error('Ogiltigt modell- eller röstnamn.');
  const apiKey = env.OPENAI_API_KEY ?? '';
  if (/[\r\n]/.test(apiKey)) throw new Error('OPENAI_API_KEY får inte innehålla radbrytningar.');
  const missing = [];
  if (!apiKey) missing.push('OPENAI_API_KEY');
  if (!voiceNumber) missing.push('ELKS_VOICE_NUMBER');
  if (!websocketNumber) missing.push('ELKS_WEBSOCKET_NUMBER');
  if (!allowedCallers.size) missing.push('ALLOWED_CALLERS');
  if (enabled === 'true' && missing.length) throw new Error(`Piloten saknar inställningar: ${missing.join(', ')}.`);
  return {
    port, secret, apiKey, proxyMode, model, voice, publicBaseUrl: publicUrl.origin,
    enabled: enabled === 'true', audioProbeMode, allowedCallers, voiceNumber, websocketNumber, missing,
    callToken: deriveToken(secret, 'call'), mediaToken: deriveToken(secret, 'media'),
    maxConcurrentCalls: integer(env, 'MAX_CONCURRENT_CALLS', 3, 1, 3),
    maxCallMs: integer(env, 'MAX_CALL_SECONDS', 1200, 10, 1200) * 1000,
    maxCallsPerHour: integer(env, 'MAX_CALLS_PER_HOUR', 10, 1, 100),
    helloTimeoutMs: 5000, aiTimeoutMs: 15000, closeTimeoutMs: 1000,
    // Caller audio is held back while the greeting plays (max this long), so line
    // noise cannot erase the greeting from the 46elks buffer before it is heard.
    greetingGuardMs: 8000,
    // Trial delay after AI configuration, not proof that the phone is audible.
    greetingDelayMs: 1200,
    // PHONE_INTERRUPTS=on lets the caller talk over the AI (normal dialogue);
    // default off = half-duplex, the AI always finishes speaking.
    interruptsEnabled: interruptsSetting(env) === 'on',
    maxBufferedBytes: 256 * 1024, maxOutputBytes: 8000 * 30,
  };
}

export function providerIp(req, proxyMode) {
  // Explicit Render PUBLIC ingress only. Never trust arbitrary X-Forwarded-For.
  let value = proxyMode === 'render' ? req.headers['cf-connecting-ip'] : req.socket.remoteAddress;
  if (typeof value !== 'string') return null;
  if (value.startsWith('::ffff:')) value = value.slice(7);
  if (!isIP(value)) return null;
  // Canonicalize IPv6, including equivalent zero padding, before allowlist lookup.
  return isIP(value) === 6 ? new URL(`http://[${value}]/`).hostname.slice(1, -1) : value;
}

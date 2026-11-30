import http from 'node:http';
import { createHmac } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { ELKS_IPS, E164, equalSecret, providerIp } from './config.mjs';
import { VoiceCall } from './call-session.mjs';

const HOUR = 60 * 60 * 1000;
const escapeHtml = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function privateRoute(url, route, token) {
  // Tokens are hex. No query strings, alternate encodings, or trailing slashes.
  return typeof url === 'string' && equalSecret(url, `/${route}/${token}`);
}

function respond(res, status, value, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    ...headers,
  });
  res.end(typeof value === 'string' ? value : JSON.stringify(value));
}

function basicAdmin(header, secret) {
  if (typeof header !== 'string' || header.length > 1024 || !header.startsWith('Basic ')) return false;
  return equalSecret(Buffer.from(header.slice(6), 'base64').toString('utf8'), `admin:${secret}`);
}

async function readForm(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') throw new Error('content_type');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8192) throw new Error('body_limit');
    chunks.push(chunk);
  }
  const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  for (const key of ['callid', 'from', 'to']) {
    if (form.getAll(key).length !== 1) throw new Error('ambiguous_form');
  }
  return form;
}

function setupHtml(config) {
  const callUrl = `${config.publicBaseUrl}/call/${config.callToken}`;
  const mediaUrl = `${config.publicBaseUrl.replace(/^http/, 'ws')}/media/${config.mediaToken}`;
  const status = config.enabled
    ? (config.audioProbeMode !== 'off' ? 'Transporttest är aktivt: två sekunders tystnad skickas utan AI och samtalet avslutas efter kvittens.' : 'Piloten är aktiverad för tillåtna testuppringare.')
    : 'Piloten är avstängd. Servern är igång men öppnar inga AI-samtal.';
  const missing = config.missing.length ? `<p>Fyll i dessa miljövariabler i Render: <strong>${escapeHtml(config.missing.join(', '))}</strong>.</p>` : '<p>De obligatoriska miljövariablerna finns. Ett verkligt provsamtal återstår.</p>';
  return `<!doctype html><html lang="sv"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CateringCare – telefonprov</title>
<style>body{font:18px/1.55 system-ui,sans-serif;max-width:850px;margin:3rem auto;padding:0 1.5rem;color:#172e35;background:#f7faf9}h1{line-height:1.2}section{background:white;border:1px solid #cddcd7;border-radius:12px;padding:1.3rem;margin:1rem 0}code,pre{font:14px/1.6 ui-monospace,monospace;overflow-wrap:anywhere;white-space:pre-wrap}a{color:#12685c}li{margin:.6rem 0}</style>
<h1>CateringCare: internt telefonprov</h1><p>${status}</p>${missing}
<section><h2>1. WebSocket-numret hos 46elks</h2><p>Skapa eller välj ett nummer med funktionen <code>websocket</code>. Klistra in följande i dess <code>websocket_url</code>:</p><pre>${escapeHtml(mediaUrl)}</pre><p>Kopiera numrets <code>number</code>-värde till <code>ELKS_WEBSOCKET_NUMBER</code> i Render. Använd inte dess interna <code>n…</code>-id.</p></section>
<section><h2>2. Det vanliga telefonnumret</h2><p>På det vanliga röstnumret hos 46elks ska <code>voice_start</code> vara denna adress:</p><pre>${escapeHtml(callUrl)}</pre><p>Spara samma vanliga telefonnummer som <code>ELKS_VOICE_NUMBER</code> i Render.</p><p>Adressen ovan svarar med följande kopplingsinstruktion när ett tillåtet samtal kommer in. Använd adressen som <code>voice_start</code>, så behålls webhookkontrollerna:</p><pre>${escapeHtml(JSON.stringify({ connect: config.websocketNumber || 'WEBSOCKET-NUMRETS number-VÄRDE' }))}</pre></section>
<section><h2>3. Tillåt provsamtal</h2><ol><li>Sätt <code>ALLOWED_CALLERS</code> till de mobilnummer som får provringa, i internationellt format (exempel <code>+46700000001</code>). Separera flera nummer med kommatecken.</li><li>Kontrollera att <code>OPENAI_API_KEY</code> är sparad direkt i Render och har tillgång till vald röstmodell.</li><li>Sätt <code>PILOT_ENABLED=true</code> och spara/driftsätt miljöändringen. Ring först när den nya versionen har startat.</li></ol><p>Välj nummerpresentation när du provringer. Dolda nummer nekas. Nummerlistan är ett testfilter och ger ingen åtkomst till kunduppgifter.</p></section>
<section><h2>Isolerat ljudtransporttest</h2><p><code>AUDIO_PROBE_MODE</code> är <strong>${escapeHtml(config.audioProbeMode)}</strong>. Standardvärdet är <code>off</code>. Om du tillfälligt väljer <code>silence</code> eller <code>paced_silence</code> används ingen OpenAI-anslutning: ett godkänt testsamtal får två sekunders tyst alaw-ljud, antingen i ett paket eller i 20 paket om 800 byte med 100 ms mellanrum. Bryggan väntar på kvittens från 46elks. En godkänd kvittens loggas som <code>transport_probe_playback_ack</code>. Återställ till <code>off</code> och driftsätt innan vanliga AI-testsamtal.</p></section>
<section><h2>Vad provet omfattar</h2><p>AI-röst via ${escapeHtml(config.model)}, ljud i båda riktningarna och avbrott. Inga kundsystem eller ärenden är anslutna. Högst ${config.maxConcurrentCalls} samtidiga samtal, ${Math.floor(config.maxCallMs / 60000)} minuter per samtal och ${config.maxCallsPerHour} starter per rullande timme i denna process.</p><p><code>/healthz</code> visar enbart att webbservern svarar. Gratis Render kan somna mellan samtal. Servern avslutar samtal vid allvarliga anslutningsfel; mänsklig överkoppling är ännu inte ansluten.</p></section>
<p>Adresserna ovan innehåller hemligheter. Dela inte sidan eller adresserna i chatt, skärmbilder, ärenden eller publika loggar. En ändrad <code>BRIDGE_SECRET</code> byter både lösenord och adresser.</p></html>`;
}

export function createBridge(config, dependencies = {}) {
  const log = dependencies.log ?? (event => console.log(JSON.stringify(event)));
  // Test injection is not configurable through environment variables or public endpoints.
  const providerIps = dependencies.providerIps ?? ELKS_IPS;
  const connectAI = dependencies.connectAI ?? (safetyId => new WebSocket(
    `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(config.model)}`,
    { headers: { Authorization: `Bearer ${config.apiKey}`, 'OpenAI-Safety-Identifier': safetyId },
      perMessageDeflate: false, maxPayload: 256 * 1024, handshakeTimeout: config.aiTimeoutMs },
  ));
  const sessions = new Set();
  const seenCalls = new Map();
  const starts = [];
  let draining = false;
  let closing;
  let failedAdmin = 0, adminWindow = Date.now();
  const fromProvider = req => !req.headers.origin && providerIps.has(providerIp(req, config.proxyMode));
  const canAccept = () => config.enabled && !draining && sessions.size < config.maxConcurrentCalls;
  function sweep() {
    const oldest = Date.now() - HOUR;
    while (starts.length && starts[0] < oldest) starts.shift();
    for (const [id, at] of seenCalls) { if (at < oldest) seenCalls.delete(id); }
  }
  function admit(callId) {
    sweep();
    const id = createHmac('sha256', config.secret).update(`call:${callId}`).digest('hex');
    if (starts.length >= config.maxCallsPerHour || seenCalls.has(id)) return false;
    seenCalls.set(id, Date.now());
    starts.push(Date.now());
    return true;
  }

  const server = http.createServer({ maxHeaderSize: 16 * 1024, headersTimeout: 10_000, requestTimeout: 10_000, keepAliveTimeout: 5000 }, async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/healthz') {
        respond(res, draining ? 503 : 200, { status: draining ? 'draining' : 'ok' });
        return;
      }
      if (req.method === 'GET' && req.url === '/') {
        respond(res, 200, 'CateringCare: internt telefonljudprov. Inställningar finns på /setup.', { 'Content-Type': 'text/plain; charset=utf-8' });
        return;
      }
      if (req.method === 'GET' && req.url === '/setup') {
        if (Date.now() - adminWindow >= 60_000) { failedAdmin = 0; adminWindow = Date.now(); }
        if (failedAdmin >= 30) { respond(res, 429, { error: 'Try later' }, { 'Retry-After': '60' }); return; }
        if (!basicAdmin(req.headers.authorization, config.secret)) {
          failedAdmin++;
          respond(res, 401, { error: 'Authentication required' }, { 'WWW-Authenticate': 'Basic realm="CateringCare setup", charset="UTF-8"' });
          return;
        }
        respond(res, 200, setupHtml(config), {
          'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        });
        return;
      }
      if (req.method === 'POST' && privateRoute(req.url, 'call', config.callToken) && fromProvider(req)) {
        if (!canAccept()) { respond(res, 200, { hangup: 'busy' }); return; }
        sweep();
        if (starts.length >= config.maxCallsPerHour) { respond(res, 200, { hangup: 'busy' }); return; }
        const form = await readForm(req);
        if (!config.allowedCallers.has(form.get('from')) || !E164.test(form.get('to')) || form.get('to') !== config.voiceNumber || !/^c[A-Za-z0-9_-]{3,127}$/.test(form.get('callid'))) {
          respond(res, 200, { hangup: 'reject' });
          return;
        }
        // No assumption that this parent callid equals the connected media leg's callid.
        respond(res, 200, { connect: config.websocketNumber });
        return;
      }
      respond(res, 404, { error: 'Not found' });
    } catch {
      if (!res.headersSent && !res.destroyed) respond(res, 400, { error: 'Invalid request' });
    }
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    const authorized = req.method === 'GET' && privateRoute(req.url, 'media', config.mediaToken) && fromProvider(req);
    if (!authorized || !canAccept()) {
      socket.end(`HTTP/1.1 ${authorized ? '503 Service Unavailable' : '403 Forbidden'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    wss.handleUpgrade(req, socket, head, elks => {
      // Reservation includes sessions waiting for hello and for the AI handshake.
      const call = new VoiceCall(elks, config, {
        connectAI, admit, log,
        onDone: session => sessions.delete(session),
      });
      sessions.add(call);
    });
  });
  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });

  return {
    server,
    stats: () => ({ active: sessions.size, draining, starts: starts.length }),
    close({ graceMs = 0 } = {}) {
      if (closing) return closing;
      draining = true;
      closing = new Promise(resolve => {
        server.close(() => {});
        server.closeIdleConnections();
        const deadline = Date.now() + graceMs;
        const check = () => {
          if (Date.now() >= deadline) for (const call of sessions) call.finish('server_shutdown');
          if (sessions.size) { setTimeout(check, 20); return; }
          wss.close(() => {});
          server.closeAllConnections();
          resolve();
        };
        check();
      });
      return closing;
    },
  };
}

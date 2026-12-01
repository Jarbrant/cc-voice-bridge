// LiveKit SIP agent settings. Errors name fields only, never their values.
export const E164 = /^\+[1-9]\d{6,14}$/;
export const AGENT_NAME = 'kundvard';

export const INSTRUCTIONS = `Du är en svensk AI-röst i ett internt telefonprov för CateringCare.
Tala lugnt och tydligt på svenska, med korta svar och en fråga i taget. Låt personen tänka färdigt.
Du har ingen tillgång till kunduppgifter, menyer, beställningar, fakturor eller ärendesystem.
Be inte om personnummer, BankID eller andra känsliga uppgifter. Påstå aldrig att något har registrerats eller ändrats.
Förklara vid sådana frågor att detta är ett telefonprov och att de vanliga kundfunktionerna ännu inte är anslutna.
Hjälp testaren bedöma ljud, svarstider, pauser och att det går att avbryta dig.`;

export const GREETING = 'Hälsa kort på svenska: säg att det här är CateringCares telefonprov och fråga hur du kan hjälpa till.';

function integer(env, key, fallback, min, max) {
  const value = (env[key] ?? String(fallback)).trim();
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
    throw new Error(`${key} måste vara ett heltal mellan ${min} och ${max}.`);
  }
  return Number(value);
}

export function livekitEnabled(env = process.env) {
  const value = (env.LIVEKIT_AGENT_ENABLED ?? 'false').trim();
  if (!['true', 'false'].includes(value)) throw new Error('LIVEKIT_AGENT_ENABLED måste vara true eller false.');
  return value === 'true';
}

export function loadLivekitConfig(env = process.env) {
  const url = (env.LIVEKIT_URL ?? '').trim();
  const apiKey = (env.LIVEKIT_API_KEY ?? '').trim();
  const apiSecret = (env.LIVEKIT_API_SECRET ?? '').trim();
  const openaiKey = (env.OPENAI_API_KEY ?? '').trim();
  const missing = [];
  if (!url) missing.push('LIVEKIT_URL');
  if (!apiKey) missing.push('LIVEKIT_API_KEY');
  if (!apiSecret) missing.push('LIVEKIT_API_SECRET');
  if (!openaiKey) missing.push('OPENAI_API_KEY');
  if (missing.length) throw new Error(`LiveKit-agenten saknar inställningar: ${missing.join(', ')}.`);
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('LIVEKIT_URL måste vara en wss://-adress.'); }
  if (parsed.protocol !== 'wss:' || parsed.username || parsed.password) throw new Error('LIVEKIT_URL måste vara en wss://-adress.');
  const allowedCallers = new Set((env.ALLOWED_CALLERS ?? '').split(',').map(x => x.trim()).filter(Boolean));
  if (!allowedCallers.size || allowedCallers.size > 20 || [...allowedCallers].some(x => !E164.test(x))) {
    throw new Error('ALLOWED_CALLERS ska innehålla 1–20 telefonnummer i +46-format, separerade med kommatecken.');
  }
  const model = (env.OPENAI_MODEL || 'gpt-realtime-2.1').trim();
  const voice = (env.OPENAI_VOICE || 'marin').trim();
  if (!/^[\w.-]{1,80}$/.test(model) || !/^[a-z]{1,30}$/.test(voice)) throw new Error('Ogiltigt modell- eller röstnamn.');
  return {
    url, apiKey, apiSecret, model, voice, allowedCallers,
    maxCallSeconds: integer(env, 'MAX_CALL_SECONDS', 1200, 30, 3600),
  };
}

// Only callers on the allowlist may spend OpenAI credits. LiveKit sets
// sip.phoneNumber on SIP participants; anything else is rejected.
export function isAllowedCaller(attributes, allowedCallers) {
  const number = attributes?.['sip.phoneNumber'];
  return typeof number === 'string' && allowedCallers.has(number.trim());
}

export function maskNumber(number) {
  return typeof number === 'string' && number.length > 4 ? `***${number.slice(-2)}` : 'unknown';
}

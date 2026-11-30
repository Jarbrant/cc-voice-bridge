# cc-voice-bridge

En liten telefonbrygga för ett **övervakat internt ljudprov** med 46elks och OpenAI Realtime. Den provar att ett telefonsamtal kan kopplas fram, att ljud går åt båda hållen och att samtalet avslutas korrekt.

**Detta är första tekniksteget, inte den färdiga CateringCare Kundvärden.** Bryggan har ingen koppling till kundregister, MenyIT, beställningar eller ärendemotorn. Den använder inte CateringCares befintliga kundregler. Godkända lokala tester och en grön hälsokontroll ersätter inte ett riktigt provsamtal med giltiga konton. Dokumentera det provet i [acceptansprotokollet](docs/acceptance.md).

## Vad du behöver

- Ett GitHub-konto med tillgång till detta repository och ett Render-konto.
- En OpenAI API-nyckel från ett projekt som har tillgång till den valda Realtime-modellen och tillgänglig API-budget. Ett ChatGPT-abonnemang ersätter inte API-kontot.
- Ett 46elks-konto, ett vanligt telefonnummer för inkommande samtal och ett separat nummer av typen WebSocket.
- De interna testarnas telefonnummer i internationellt format, E.164. Endast dessa nummer ska tillåtas i första provet.

Bryggan ansluter till OpenAI direkt med `gpt-realtime-2.1`. Den använder **inte** Lovable AI Gateway eller den befintliga Kundvärdens modell `openai/gpt-live-1`. Ett bra resultat här visar att telefontransporten fungerar; det bevisar inte att Kundvärdens verksamhetsfunktioner fungerar över telefon.

## Starta på Render

[Öppna den färdiga Render-konfigurationen](https://render.com/deploy?repo=https%3A%2F%2Fgithub.com%2FJarbrant%2Fcc-voice-bridge). Du får granska tjänsten och ange din API-nyckel i Render innan något driftsätts.

### 1. Skapa tjänsten med piloten avstängd

1. Välj **New → Blueprint** i Render och anslut `Jarbrant/cc-voice-bridge`.
2. Använd repositoryts `render.yaml`. Den anger **Free**, region **Frankfurt**, en instans och avstängd automatisk driftsättning.
3. Fyll i `OPENAI_API_KEY` när Render ber om den. Spara nyckeln som miljövariabel i Render, aldrig i GitHub.
4. Render skapar `BRIDGE_SECRET` automatiskt. Låt `PILOT_ENABLED` vara `false`.
5. Skapa tjänsten. Render kör `npm ci && npm test` och därefter `npm start`.
6. Öppna `https://<ditt-tjänstnamn>.onrender.com/healthz`. Ett lyckat svar visar att serverprocessen svarar. **Det kontrollerar inte API-nyckeln, modellåtkomst eller telefonkopplingen.**

Blueprinten väljer ingen betald Render-instans. Telefontrafik och OpenAI-användning kan ändå kosta pengar när provsamtal görs.

### 2. Skaffa och fyll i de två 46elks-numren

46elks Realtime Voice använder två olika nummerresurser:

| Nummer | Uppgift | Miljövariabel |
| --- | --- | --- |
| Vanligt nummer med röststöd | Det nummer som testaren ringer | `ELKS_VOICE_NUMBER` |
| Nummer av typen WebSocket | Kopplar ljudet till bryggan | `ELKS_WEBSOCKET_NUMBER` |

Skapa eller välj det vanliga numret i ditt 46elks-konto och skaffa ett WebSocket-nummer enligt [46elks Realtime Voice-dokumentation](https://46elks.com/docs/realtime-voice). Om valet inte finns i din kontovy, be 46elks hjälpa dig att aktivera rätt nummerresurs.

I Render, under tjänstens **Environment**, fyller du därefter i:

- `ELKS_VOICE_NUMBER`: det vanliga numret i E.164-format.
- `ELKS_WEBSOCKET_NUMBER`: exakt det `number`-värde som 46elks lämnar för WebSocket-resursen. Använd inte resursens `id` eller dess URL, och gör inte om värdet till ett vanligt telefonnummer.
- `ALLOWED_CALLERS`: de interna testarnas nummer i E.164-format, åtskilda med kommatecken.

Spara variablerna och låt Render starta tjänsten med den nya konfigurationen. Behåll `PILOT_ENABLED=false` under denna del. Nummerfälten är avsiktligt tomma i repositoryt; använd dina egna uppgifter i Render.

### 3. Koppla 46elks till de privata adresserna

1. Öppna `https://<ditt-tjänstnamn>.onrender.com/setup`.
2. Logga in med användarnamnet **admin** och värdet på `BRIDGE_SECRET` från Render som lösenord.
3. Sidan visar de färdiga privata konfigurationsadresserna och konfigurationen för `voice_start`. Den visar inga API-nycklar.
4. På **det vanliga numret** i 46elks sätter du `voice_start` till HTTPS-adressen för `/call/<token>` som sidan visar.
5. På **WebSocket-numret** sätter du `websocket_url` till WSS-adressen för `/media/<token>` som sidan visar.

Använd adresserna exakt som `/setup` visar dem. Token för `/call` och token för `/media` är olika. Lägg inte in en statisk `connect`-instruktion direkt på det vanliga numret: webhooken `/call/<token>` ska först pröva om samtalet får kopplas vidare.

Adresserna innehåller åtkomsthemligheter. Förvara dem i Render och 46elks, och ta bort dem ur skärmbilder och felrapporter. Om du byter `BRIDGE_SECRET` ändras båda adresserna; uppdatera då båda nummerinställningarna.

### 4. Slå på och gör det första provet

1. Kontrollera att endast avsedda interna testnummer finns i `ALLOWED_CALLERS`.
2. Sätt `PILOT_ENABLED=true` i Render och spara konfigurationen.
3. Öppna `/healthz` strax före provet och invänta ett lyckat svar. På Free kan en vilande tjänst behöva ungefär en minut för att starta.
4. Ring det vanliga 46elks-numret från ett tillåtet testnummer. Använd påhittade exempel och följ [acceptansprotokollet](docs/acceptance.md).
5. Sätt `PILOT_ENABLED=false` när det övervakade provet är slut. Kontrollera efter omstarten att nya samtal avvisas.

**Render Free passar detta övervakade teknikprov.** Efter 15 minuter utan inkommande trafik kan tjänsten vila. HTTP-anrop och meddelanden på befintliga WebSocket-anslutningar räknas som aktivitet. Aktiva ljudströmmar drabbas alltså inte automatiskt av just den inaktivitetstimern, men Free kan fortfarande startas om och en sovande tjänst ger för lång uppstart för en tillförlitlig telefonkundtjänst. Använd inte en extern väckningstjänst för att dölja detta i acceptansprovet. [Källa: Render Free](https://render.com/docs/free).

## Konfiguration

| Variabel | Standard / exempel i mallen | Betydelse |
| --- | --- | --- |
| `OPENAI_API_KEY` | Tom, anges i Render | Hemlig OpenAI API-nyckel |
| `BRIDGE_SECRET` | Genereras av Render | Lösenord för `/setup` och grund för två separata URL-token |
| `PILOT_ENABLED` | `false` | Måste aktiveras innan samtal tillåts |
| `ELKS_VOICE_NUMBER` | Tom | Vanligt inkommande 46elks-nummer, E.164 |
| `ELKS_WEBSOCKET_NUMBER` | Tom | Exakt `number`-värde för 46elks WebSocket-resurs |
| `ALLOWED_CALLERS` | Tom | Kommateckenseparerad lista över högst 20 interna testnummer i E.164-format |
| `OPENAI_MODEL` | `gpt-realtime-2.1` | Modell för det fristående ljudprovet |
| `OPENAI_VOICE` | `marin` | Realtime-röst |
| `PROXY_MODE` | `render` i blueprint, annars `direct` | Hur källans IP-adress bestäms; se säkerhetsavsnittet |
| `PUBLIC_BASE_URL` | Valfri | Publik HTTPS-basadress; annars används `RENDER_EXTERNAL_URL` på Render |
| `MAX_CONCURRENT_CALLS` | `3` | Högsta antal samtidiga samtal i denna process; tillåtet intervall 1–3 |
| `MAX_CALL_SECONDS` | `1200` | Högsta samtalslängd, 20 minuter; tillåtet intervall 10–1200 sekunder |
| `MAX_CALLS_PER_HOUR` | `10` | Processlokal begränsning av samtalsfrekvens; tillåtet intervall 1–100 |
| `PORT` | Sätts av Render | Gemensam port för HTTP och WebSocket |

Kapacitets- och frekvensgränserna finns i processens minne. De är ingen kontogemensam budgetgräns och processens tillstånd försvinner vid omstart. Kör **en process i en instans utan autoskalning**. Flera instanser kräver gemensam samordning innan samma skydd kan gälla för hela tjänsten.

## Lokal utveckling

Använd Node.js 24 och den låsta beroendefilen:

```sh
npm ci
npm test
cp .env.example .env
```

Fyll i `.env` lokalt. Behåll `PROXY_MODE=direct` och `PILOT_ENABLED=false` när du bara testar processens start och hälsokontroll. Skapa en egen slumpmässig `BRIDGE_SECRET` på 32–256 tecken; återanvänd inte en produktionshemlighet. Exempel på ett lokalt kommando som skapar en sådan hemlighet:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Startkommandot läser `.env` om den finns:

```sh
npm start
```

För ett riktigt 46elks-samtal behövs en publik HTTPS/WSS-adress och en verifierad konfiguration för trafikens väg till servern. En lokal tunnel är inte automatiskt samma betrodda proxy som Render. Ändra inte källkontrollerna för att få ett lokalt test att passera.

## Teknisk bilaga

### Transport och endpoints

Det vanliga 46elks-numret skickar först en HTTP-callback till `/call/<token>`. Ett godkänt samtal kopplas till det konfigurerade WebSocket-numret. 46elks ansluter sedan till `/media/<token>`, där bryggan öppnar en separat Realtime-anslutning mot OpenAI när dess inträdeskontroller är godkända.

| Endpoint | Användning |
| --- | --- |
| `GET /healthz` | Publik liveness-kontroll, ingen AI-verifiering |
| `GET /setup` | Privata konfigurationsuppgifter bakom Basic-inloggning |
| `POST /call/<token>` | 46elks callback för inkommande samtal |
| `WS /media/<token>` | 46elks ljudanslutning; publikt endast via WSS |

På Render lyssnar en HTTP-server på `0.0.0.0:PORT`, och Render terminerar den publika TLS-anslutningen. I lokalt `direct`-läge binds servern till `127.0.0.1`, så att den lokala inställningssidan inte oavsiktligt exponeras på nätverket. Annan hosting kräver ett uttryckligt val av bindning och en verifierad TLS-/proxygräns. 46elks-formatet `alaw` (G.711 A-law, europeisk telefonistandard) vid 8 kHz motsvarar OpenAI-formatet `audio/pcma`, så denna transport behöver ingen mellanliggande omsampling. Protokollmeddelanden, avbrott och avslut måste ändå hanteras på respektive sida. Se [46elks Realtime Voice](https://46elks.com/docs/realtime-voice) och [Render WebSockets](https://render.com/docs/websocket).

### Inträdeskontroller

Bryggan kombinerar kontroller av 46elks dokumenterade källadresser, egna hemliga URL-token, konfigurerade nummer och tillåtna uppringare innan en avgiftsbelagd OpenAI-anslutning öppnas. Tom eller ofullständig pilotkonfiguration ska inte göra anslutningen öppen för alla.

`BRIDGE_SECRET` används för att avleda separata HMAC-SHA256-token i hexformat för webhook och ljudanslutning. Hela Render-hemligheten behöver därför inte placeras i en URL. En källadress visar att trafiken kommer från leverantören; den visar inte ensam vilket 46elks-konto som skickade den. URL-token kompletterar denna kontroll.

Telefonnumret i en tillåtelselista är **inte säker identifiering av en kund**. Detta prov ger ingen behörighet att läsa kunduppgifter eller ändra beställningar. Webhookens `callid` och WebSocket-meddelandets `callid` behandlas inte som garanterat samma ID; lösningen förlitar sig inte på en odokumenterad sådan likhet.

### Proxygräns på Render

`PROXY_MODE=render` är endast avsett för trafik som kommit in via **Render-tjänstens publika Cloudflare-ingång**. Där används `CF-Connecting-IP` för den ursprungliga källadressen. Bryggan faller inte tillbaka till `X-Forwarded-For`.

Renders privata nätverk går inte genom samma Cloudflare-ingång. En klient där kan själv ange en sådan header, så en befintlig header bevisar inte trafikens ursprung. Exponera inte tjänsten för obetrodda direkta eller privata klienter med `PROXY_MODE=render`. Vid annan hosting behöver proxygränsen bedömas igen; `direct` använder den anslutande socketens adress. Verifiera avvisning av förfalskade headers på den verkliga driftsättningen enligt acceptansprotokollet. [Källa: Renders beskrivning av klient-IP och proxyförtroende](https://render.com/articles/host-pocketbase-on-render).

46elks kan ändra sina serveradresser. Kontrollera listan mot [46elks IP-adresser](https://46elks.com/docs/ip-addresses) vid underhåll, utan att ersätta listan med ett generellt tillåt-allt-läge.

### Drift och loggar

Appen ska inte logga råaudio, transkript, API-nycklar eller de privata konfigurationsadresserna. Ljudet skickas till de anslutna leverantörerna för att genomföra samtalet; avsaknad av lokala ljudloggar betyder inte att ljudet stannar på Render.

Modellen producerar ljud snabbare än det spelas. Bryggan skickar därför utljudet i små tidsstyrda paket och använder 46elks `sync` som konservativ uppspelningskvittens. Om en kvittens uteblir stängs uppspelningsspårningen av för resten av samtalet för att en sen kvittens inte ska räknas till fel svar. Ett senare avbrott kan då göra att AI:n glömmer mer av sitt svar än kunden faktiskt hann höra. Detta behöver lyssningstestas och ska inte användas som underlag för kundgodkännanden.

Uppstartsbufferten rymmer fem sekunder inkommande ljud. En ovanligt långsam AI-uppkoppling kan därför avslutas med `input_queue_limit` före den yttre startgränsen på 15 sekunder. Bufferten växer aldrig obegränsat.

En driftsättning eller omstart kan bryta pågående WebSocket-samtal. Därför är automatisk driftsättning avstängd i blueprinten. Gör manuella uppdateringar mellan provsamtal. En lyckad återstart återställer inte ett redan avbrutet telefonsamtal. Render har stöd för långlivade WebSocket-anslutningar, men de är bundna till den körande instansens livslängd. [Källa: Render WebSockets](https://render.com/docs/websocket).

### Nästa steg för CateringCare

När transportprovet är godkänt ska telefonkanalen anslutas till **samma gemensamma verksamhetskärna som den befintliga Kundvärden**: godkänd konfiguration, behörighetskontroller och kontrollerade serverfunktioner för kundsystem och ärenden. Återanvänd dessa funktioner och versionshantera dem gemensamt. En parallell kopia av kundregler i denna bryggas prompt skulle behöva underhållas separat och är inte målet med detta repository.

Bedöm därefter bemanning och överlämning, identifiering, längre samtal och lämplig kontinuerlig drift utifrån verkliga provresultat. Att slå på denna pilot ersätter inte det arbetet.

### Källor

Konfigurationsunderlaget kontrollerades den 30 november 2026:

- [46elks: Realtime Voice och WebSocket-protokoll](https://46elks.com/docs/realtime-voice)
- [46elks: konfigurera nummer](https://46elks.com/docs/configure-number)
- [46elks: ta emot samtal](https://46elks.com/docs/receive-call)
- [46elks: tillåtna källadresser](https://46elks.com/docs/ip-addresses)
- [OpenAI: Realtime WebSocket-anslutning](https://developers.openai.com/api/docs/guides/realtime-websocket)
- [OpenAI: Realtime klienthändelser](https://developers.openai.com/api/reference/resources/realtime/client-events)
- [Render: Blueprint-specifikation](https://render.com/docs/blueprint-spec)
- [Render: Free-begränsningar](https://render.com/docs/free)
- [Render: WebSockets och omstarter](https://render.com/docs/websocket)
- [Render: publika klientadresser och proxyförtroende](https://render.com/articles/host-pocketbase-on-render)


## Felsökning av korta telefonsamtal (diagnostik v0.2)

Denna version lägger till endast metadata och räknare, **inte** inspelning, transkript,
telefonnummer, 46elks-callid, hemliga URL-token eller leverantörernas fritext.
Efter ett kort samtal, filtrera Render-loggarna på det lokalt genererade sessions-id:t:

- `call_admitted` och `audio_ready`: kopplingen startade.
- `input_audio_started`: telefonen skickade faktiskt ljud mot AI:n.
- `ai_first_audio`: AI:n genererade första ljudpaketet.
- `speech_detected_without_playback`: VAD registrerade ljud utan att AI-ljud spelades; inget onödigt `interrupt` skickas till 46elks.
- `caller_interrupt`: en pågående AI-uppspelning avbröts.
- `provider_bye`: 46elks skickade `bye`. `reason` kategoriseras till en strikt tillåtelselista; leverantörens `message` loggas aldrig.
- `transport_closed`: transporten stängdes innan ett dokumenterat `bye` togs emot.
- `call_ended`: duration, `provider_reason` och räknare för in-/utgående ljudpaket.

Om `provider_bye:hangup` inträffar efter några sekunder, pekar det mot att telefonsidan
avslutade samtalet, men inte nödvändigtvis vem eller varför. Jämför tidslinjen hos
46elks och låt testaren beskriva om talet hördes före avslutet. Undvik att
driftsätta ytterligare ändringar under pågående samtal.

**Viktigt:** tidigare skärmbilder delade en komplett privat webhookadress.
Rotera `BRIDGE_SECRET` och uppdatera båda 46elks-adresserna innan framtida
exponerade tester. Repo-filerna innehåller inga riktiga hemligheter.


## Isolerat 46elks-transportprov (2026-11-30)

När `provider_bye` visar `reason:error` precis efter `ai_first_audio` kan
`AUDIO_PROBE_MODE=silence` användas för ett avgränsat **internt** test.
Standard är `off`. Behåll `ALLOWED_CALLERS` begränsat och `PILOT_ENABLED=true`
bara under ett övervakat prov. En `silence`-session skapar **ingen** OpenAI-anslutning,
skickar en enda tvåsekunders Base64-kodad G.711 µ-law-tystnad i formatet
`alaw`, sedan `sync`, och väntar på 46elks kvittens före `bye`.
Telefonen kan vara helt tyst och ska avslutas automatiskt efter testet.
`transport_probe_playback_ack` visar att 46elks accepterat och spelat upp
ljud före `sync`; `provider_bye:error` före kvittens pekar på transportprotokollet.
`transport_probe_no_ack` inträffar om kvittensen uteblir efter åtta sekunder.

**Instruktion:** lägg `AUDIO_PROBE_MODE=silence` i Render Environment, gör en
manuell driftsättning och ring en gång från ett tillåtet testnummer.
Kontrollera `transport_probe_started`, `transport_probe_playback_ack`,
`provider_bye` och `call_ended`. Ändra därefter tillbaka till
`AUDIO_PROBE_MODE=off` och driftsätt igen. Rör inte 46elks-numren.

Vid fel loggas nu `provider_bye.error_category` med enbart begränsade
kategorier som `audio_payload`, `audio_format`, `protocol`, `buffer`,
`transport`, `timeout` och `unspecified`. Leverantörens ursprungliga
`message` loggas inte och kan inte användas som instruktion.
Ett isolerat test bevisar inte att OpenAI-ljud fungerar under vanliga samtal.


## Paced silence: jämförelse med strömmad AI-uppspelning

`AUDIO_PROBE_MODE=paced_silence` är ett **tillfälligt internt diagnostikläge**.
Det använder samma protokoll `sending/alaw` som normaldriften men skapar ingen
OpenAI-session. Det skickar 20 separata ljudpaket à 800 byte (100 ms vid 8 kHz),
med cirka 100 ms mellan varje paket. Systemet skickar en enda `sync` efter
sista paketet och väntar på 46elks kvittens innan `bye`. Det skickar aldrig
flera paket på en gång för att ta igen förseningar i timers. Maximal väntetid
är 12 sekunder.

Loggutfall att jämföra:

- `transport_probe_started` ska visa `mode:paced_silence`.
- `transport_probe_frames_sent` ska ange 20 paket, 16 000 byte.
- `transport_probe_playback_ack` ska visa accepterad uppspelning.
- `provider_bye` anger kategoriserad leverantörsorsak, aldrig leverantörens fritext.
- `call_ended` visar `probe_mode:paced_silence`, `output_packets:20` och `probe_acknowledged:true` vid godkänd kvittens.

**Sätt tillbaka `AUDIO_PROBE_MODE=off` och gör en ny deploy efter testet.**
Nummer, token och API-nycklar ändras inte för testet. Exponerade token
måste fortfarande roteras innan extern användning.


## Diagnostisk ändring: sync först efter komplett AI-svar

Efter ett godkänt isolerat prov med `paced_silence` i 20 paket ändras
normaldriftens `sync` till **en markör först när hela AI-svaret är färdigt
och den lokala ljudkön är tömd**. Tidigare skickades en första `sync`
efter cirka 3200 byte mitt under ljudströmmen. Sändningstakt, ljudformat,
paketstorlek och säkerhetstak lämnas oförändrade för att isolera effekten.

Vid `provider_bye` loggas nu elapsed_ms, ms_since_last_frame, pending_sync,
sync_sent_count och queued_bytes utan personuppgifter eller fritext från 46elks.
46elks `reason:error` avslutar som `provider_error`, inte `caller_ended`.
Orsaken `done` får en egen igenkänd kategori.

**Avvägning:** Med `sync` endast i slutet finns ingen bekräftad
uppspelningsposition under ett pågående svar. Vid avbrott används därför
konservativt 0 ms för `conversation.item.truncate` fram till kvittens.
Det kan innebära att AI tappar en del redan hörd kontext, men förhindrar
att den felaktigt antar att kunden hört ord som ännu inte spelats upp.

För nästa interna prov: håll `AUDIO_PROBE_MODE=off`, driftsätt senaste godkända
commit och ring ett enda test. Jämför `ai_first_audio`,
`playback_sync_sent`, `provider_bye` och `call_ended`.

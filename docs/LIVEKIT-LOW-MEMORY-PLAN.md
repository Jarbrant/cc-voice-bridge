# AO-CC-LK-002: Stabil LiveKit-telefonpilot utan onödig Render-uppgradering

**Status:** PLAN, ej godkänd för automatisk produktionsändring
**Datum:** 2026-12-01
**Ägare:** CateringCare
**Mål:** Få ett tillåtet inkommande SIP-samtal att ansluta och ge hörbar AI-hälsning utan omstart. Välj minsta fungerande driftkostnad.

## Verifierade fakta
- Render har uttryckligen meddelat att `cc-voice-bridge` **överskridit instansens minnesgräns** och startats om. OOM/minnestak är därför ett bekräftat driftproblem, inte enbart en hypotes.
- Tidigare loggar: LiveKit worker registrerad, `received job request`, `lk_job_offer_received` och `lk_job_accepted`. Ingen `lk_job_entry_started` syntes i det tillgängliga samtalsutdraget.
- `render.yaml` deklarerar `plan: free`, en instans och manuella deployer (`autoDeployTrigger: "off"`). Render-dashboardens faktiska instansstorlek och deploy-commit måste kontrolleras.
- `server.mjs` kör en HTTP-brygga och LiveKit som en separat Node-barnprocess. LiveKit kan i sin tur köra separata jobbprocesser.
- `--max-old-space-size=192` är **inte** ett globalt RSS-tak. Varje process samt native-moduler, stack, buffertar och RTC-minne förbrukar RAM.
- PR #2 (`ba2ece8`) satte `numIdleProcesses: idleJobProcesses()` med standard 0 och lade till processloggar. **Det är ännu inte verifierat om exakt @livekit/agents 1.11.0 respekterar 0 eller ersätter det med ett standardvärde.** Påstå därför inte att besparingen är realiserad.

## Fas A: reproduktion och mätning (ingen säkerhetssänkning)
1. Bekräfta att Render kör commit `ba2ece8` eller nyare, vilka env-inställningar som faktiskt används (endast namn och ofarliga booleska/numeriska värden), och att `LIVEKIT_NOISE_CANCELLATION=false`.
2. Kontrollera källkoden för installerad `@livekit/agents@1.11.0`, särskilt hur `ServerOptions.numIdleProcesses` behandlar 0 och hur jobbprocesser startas. Dokumentera exakt kodställe/test. Ändra inte värdet blint.
3. Logga på ett integritetssäkert sätt total processuppsättning (PID/PPID), process-RSS, minnesmått och start/exit-signal vid jobbstart. Mät även **total RSS för hela processfamiljen**, inte bara `process.memoryUsage()` i en process. Undvik hemligheter, samtalsljud, fullständiga nummer och transkript.
4. Kör ett kontrollerat testsamtal i taget från tillåtet nummer. Dokumentera Render Memory-mätning, Events/omstartstid, och händelsekedjan `lk_job_accepted` -> `lk_job_entry_started` -> `lk_room_connected` -> `lk_session_started` -> `lk_greeting_requested`.
5. Jämför tomgång med samtalsstart och lägg till marginal för minnestoppar. Om processen dödas före entry: utred spawn/workerinit och minne innan SIP/ljudjusteringar.

## Fas B: kodoptimering bakom säkra tester
1. Säkerställ med enhets-/integrationstest att konfiguration för **0 förvärmda jobbprocesser** verkligen fungerar i 1.11.0. Om API:t inte stödjer 0 ska annan dokumenterad lösning användas; inga antaganden.
2. Begränsa **pilotens** LiveKit-samtal till en aktiv session om serverkapaciteten kräver det; behåll strikt `ALLOWED_CALLERS`, tidsgräns och avvisning för obehöriga. Redovisa vilket lager som upprätthåller samtidighetsgränsen. Ändra inte produktionsfunktioner för vanliga kunder.
3. Undvik dubbel laddning av stora native-beroenden och se till att brusreducering är avstängd i 512 MB-konfigurationen. Verifiera med faktiskt processminne.
4. Gör timeout/startfel/child-exit tydliga med korrelations-ID och sanerade loggar. Skydda mot oändliga omstartsslingor.
5. Behåll fungerande säkerhetsgränser och lägg till regressionstester. Först PR, GitHub Actions `npm run check` + `npm test`, sedan granskning och merge.

## Fas C: beslut om Render-abonnemang
- **Behåll Free** endast om flera kontrollerade samtal fungerar, ingen OOM/omstart sker och uppmätt peak-minne har rimlig marginal mot gränsen.
- **Uppgradera till en instans med minst 2 GB RAM** om ett enda avsett samtal fortfarande spränger 512 MB trots bekräftade optimeringar, eller om tillräcklig marginal inte går att nå. Kontrollera aktuellt planutbud och pris i Render innan beställning.
- En plan med samma 512 MB RAM är **inte** en kapacitetslösning enbart för att den är betald.
- Utgå inte från att 2 GB automatiskt garanterar bra ljud, särskilt vid flera samtidiga samtal. Mät även latens och ljudavbrott.

## Acceptanskriterier
- CI grönt och versions-/driftinställningar dokumenterade.
- Minst fem successiva manuella pilotsamtal med hörbar tvåvägsaudio och begriplig första hälsning.
- Noll OOM-omstarter i testsamlingen, och dokumenterad minnesmarginal.
- Ingen obehörig uppringare får tillgång till OpenAI.
- Ingen loggning av telefonnummer i klartext, API-nycklar, ljud eller transkript.
- Återställningsväg: revert av kodcommit och kontrollerad manuell deploy; återställ env-konfiguration om den ändrats.

## Genomförandeordning
**A före B före C.** Kör ingen automatisk uppgradering, ändra inte kundbehörigheter, lägg inte in secrets i GitHub och slå inte på automatisk driftsättning. Bevara historiken och redovisa faktiska resultat efter varje fas.

## Filer att granska
`agent.mjs`, `server.mjs`, `lib/agent-runtime.mjs`, `lib/nc.mjs`, `lib/livekit-config.mjs`, `render.yaml`, `package-lock.json`, `test/agent-runtime.test.mjs` och LiveKits installerade worker-/options-implementation.

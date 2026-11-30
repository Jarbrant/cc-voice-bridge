# Acceptansprotokoll för internt telefonprov

Detta protokoll skiljer ett godkänt kodtest från ett faktiskt verifierat telefonsamtal. **Alla rutor är från början omarkerade.** Kryssa bara sådant som har kontrollerats i angiven version och miljö. Ett svar från `/healthz` verifierar endast serverns liveness.

Provet gäller telefontransporten. Det godkänner inte Kundvärdens verksamhetsregler, kundidentifiering, åtkomst till personuppgifter eller användning mot riktiga kunder.

## Provtillfälle

| Uppgift | Fyll i efter kontroll |
| --- | --- |
| Datum och ansvarig testare | |
| Git-commit | |
| Render-miljö och instansplan | |
| OpenAI-modell och röst | |
| 46elks-numren konfigurerade | Ja/nej; skriv inte privata nummer eller URL-token här |
| Tillåtna interna testare kontrollerade | Ja/nej |
| Lokala testresultat | |
| Verkligt provsamtal genomfört | Ja/nej |
| Resultat och kvarstående fel | |

Spara inte API-nycklar, Basic-lösenord, konfigurationsadresser med token, ljudfiler eller transkript som testbevis i repositoryt. Ange relevanta statuskoder och avidentifierade observationer.

## 1. Kod och stängd grundkonfiguration

- [ ] `npm ci` och `npm test` har slutförts med Node.js 24 i aktuell commit.
- [ ] Enbart avsedda beroenden och inga hemligheter finns i repositoryt.
- [ ] Render kör en process i en instans, utan autoskalning och med automatisk driftsättning avstängd.
- [ ] Tjänsten startar med `PILOT_ENABLED=false` och `/healthz` svarar.
- [ ] En grön hälsokontroll rapporteras inte som bevis för fungerande OpenAI-konto.
- [ ] Avstängd pilot eller ofullständig nummer-/tillåtelselistekonfiguration öppnar ingen OpenAI-anslutning.
- [ ] `/setup` kräver Basic-inloggning och visar inga API-nycklar.

## 2. Inträdeskontroller före AI-kostnad

Kontrollera negativa fall med isolerade tester där det går. Komplettera med kontroller mot den faktiska Render-ingången: lokala enhetstester kan inte bevisa hur proxykedjan behandlar headers.

- [ ] Saknad eller felaktig token för webhook avvisas.
- [ ] Saknad eller felaktig token vid WebSocket-upgrade avvisas.
- [ ] Fel källadress avvisas även med rätt token.
- [ ] Ett vanligt externt HTTP-/WebSocket-anrop kan inte komma förbi källkontrollen genom en påhittad `X-Forwarded-For`.
- [ ] Ett försök att ange egen `CF-Connecting-IP` via den publika Render-adressen kan inte förfalska en tillåten källa.
- [ ] Trafik från obetrodda privata/direkta nätverksklienter har ingen betrodd väg runt den publika proxygränsen.
- [ ] Okänd eller dolt uppringande nummer avvisas; tom `ALLOWED_CALLERS` tillåter ingen.
- [ ] Felaktigt destinationsnummer och ogiltiga inledande protokollmeddelanden avvisas.
- [ ] Ingen av dessa avvisningar öppnar en avgiftsbelagd OpenAI-anslutning.
- [ ] Att webhookens och WebSocket-anslutningens call-ID kan skilja sig åt skapar inget odokumenterat identitetskrav.

För 46elks konfigureras vanliga numrets `voice_start` med webhookadressen från `/setup`; dess svar avgör vidarekopplingen. WebSocket-numrets `websocket_url` anges separat. Genomför inte provet genom att tillfälligt stänga av käll- eller tokenkontrollerna.

## 3. Första riktiga ljudprovet

Aktivera piloten bara för det övervakade provet. Väck Free-tjänsten med ett vanligt besök på `/healthz` och invänta svar innan det första samtalet.

- [ ] Ett tillåtet internt testnummer når fram via det vanliga 46elks-numret och det separata WebSocket-numret.
- [ ] Den konfigurerade OpenAI API-nyckeln fungerar med den valda modellen. Detta verifieras genom det faktiska samtalet.
- [ ] Ett normalt svenskt yttrande hörs och besvaras begripligt i telefonen.
- [ ] Ljudet har rätt hastighet, tonhöjd och nivå utan återkommande knaster eller kraftig distorsion.
- [ ] Flera turer fungerar, även efter en kort naturlig paus.
- [ ] När testaren avbryter ett pågående svar stoppas det gamla uppspelade svaret och nästa tur fungerar.
- [ ] Ett avbrott lämnar inte gammalt ljud i kön som börjar spelas upp senare.
- [ ] Vanliga bakgrundsljud leder inte till en låst eller oändligt omstartande session.
- [ ] När testaren lägger på stängs även OpenAI-anslutningen och samtalsplatsen frigörs.

### Föreslagna mätmål

Detta är projektets första bedömningsmål, inte leverantörslöften. Anteckna utfall innan målen används som godkännandekrav.

| Observation | Föreslaget mål för ett första prov |
| --- | --- |
| Från avslutat normalt yttrande till hörbart svar | Vanligen högst cirka 2 sekunder efter att samtalet har kopplats upp |
| Avbrott medan AI:n talar | Det gamla svaret upphör märkbart snabbt; mät fördröjningen och notera återstående ljud |
| Stabilitet | Ett sammanhängande prov på minst 5 minuter med flera turer och avbrott |
| Begriplighet | Testaren förstår svaren utan att behöva upprepa dem på grund av tekniska ljudfel |

Notera också vad som händer efter längre pauser. En transport kan fungera väl för snabba testfraser och ändå behöva justeringar för en äldre person som talar långsamt.

## 4. Fel, gränser och städning

Verifiera resursgränser med mockade anslutningar eller en tillfällig isolerad testkonfiguration där det är möjligt. Skapa inte många avgiftsbelagda samtal bara för att nå standardgränserna.

- [ ] Antalet samtidiga samtal begränsas enligt `MAX_CONCURRENT_CALLS` och platser frigörs efter fel och avslut.
- [ ] Tidsgränsen enligt `MAX_CALL_SECONDS` avslutar båda anslutningarna och återstående timers.
- [ ] Frekvensgränsen enligt `MAX_CALLS_PER_HOUR` hindrar fler försök inom den avsedda perioden.
- [ ] Ett felaktigt eller otillgängligt OpenAI-konto orsakar ingen obegränsad återanslutningsloop.
- [ ] Ett tidigt avbrott från 46elks lämnar ingen väntande OpenAI-session.
- [ ] Ett tidigt avbrott från OpenAI lämnar ingen hängande telefonljudsession.
- [ ] Ogiltiga eller för stora meddelanden avvisas utan att hela serverprocessen avslutas.
- [ ] Loggar innehåller inte råaudio, transkript, API-nycklar eller URL-token.

Gränserna är processlokala och minnet försvinner vid omstart. Ett lyckat gränstest får inte beskrivas som att telefon- eller OpenAI-kontot har en bindande total kostnadsgräns.

## 5. Render Free och uppdateringar

- [ ] En kallstart har provats separat och dess väntetid har dokumenterats. Ett uppvärmt prov redovisas som uppvärmt.
- [ ] Teamet känner till att Free kan vila efter 15 minuter utan inkommande trafik; meddelanden på en aktiv WebSocket räknas som aktivitet.
- [ ] Teamet känner till att omstarter och driftsättningar kan bryta pågående samtal, även när inaktivitetstimern inte gör det.
- [ ] En kontrollerad omstart lämnar ingen felaktig uppgift om att det tidigare telefonsamtalet återupptagits.
- [ ] Manuella driftsättningar planeras mellan provsamtal.
- [ ] Piloten har stängts med `PILOT_ENABLED=false` efter provet och nya samtal avvisas.

## Beslut efter provet

| Beslutspunkt | Resultat |
| --- | --- |
| Kodtester godkända | Ej verifierat / godkänt / underkänt |
| Inträdeskontroller på verklig drift verifierade | Ej verifierat / godkänt / underkänt |
| Verklig telefontransport verifierad | Ej verifierat / godkänt / underkänt |
| Ljud och avbrott bedömda | Ej verifierat / godkänt / underkänt |
| Nästa korrigering eller prov | |

Ett godkänt internt prov ger underlag för nästa implementation: anslut telefonkanalen till CateringCares gemensamma verksamhetskärna och befintliga kontroller. Kundpilot kräver att den integrationen och dess beteende har verifierats. Kopiera inte in kundregler i detta repository som ersättning för den anslutningen.

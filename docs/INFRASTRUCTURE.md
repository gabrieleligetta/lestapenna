# Infrastruttura della community

Questa è la decisione operativa per mantenere stabile il bot pubblico spendendo
il meno possibile. Non è una promessa di capacità illimitata: l'istanza condivisa
usa oggi una VM gratuita e protegge le sessioni già in corso rifiutando nuovo
carico quando non può sostenerlo in sicurezza. Il limite pubblico corrente è di
**quindici registrazioni contemporanee in quindici gilde Discord**, una per gilda
(dal 5 settembre 2026, dopo che la catena di filtri è uscita dall'acquisizione e
sette rampe hanno stabilito il gradino: vedi «Sette rampe» più sotto).

## Architettura corrente

Il deploy di produzione usa la stessa immagine in due processi sulla stessa VM:

```text
Discord ──▶ gateway/API ──▶ Redis/BullMQ ──▶ worker di processing
                │                    │
                └─ acquisizione audio   └─ mix, upload, trascrizione, IA
                         │
                    SQLite in WAL
                    (volume locale condiviso)
```

Il gateway ha priorità CPU e non aspetta il completamento del processing. La
fine registrazione mette una sessione in una coda durevole; il worker la miscela
una alla volta, limita gli upload e completa i job audio. La finalizzazione torna
al gateway, l'unico processo che invia messaggi Discord. Dopo un riavvio, le
sessioni incomplete vengono riaccodate in base alla fase salvata nel database.

I default conservativi sono:

| Controllo | Default | Motivo |
|---|---:|---|
| gilde in registrazione | 15 | 30 parlanti puliti 7/7, e 15 tavoli ci stanno anche a 2 ciascuno |
| sessioni pendenti per gilda | 2 | una gilda non può saturare tutta la coda |
| core del worker | 3 | ci gira anche la catena di filtri, uscita dall'acquisizione |
| passate audio del worker | 1 se qualcuno registra, 3 se no | `AUDIO_IDLE_PARALLELISM` |
| upload contemporanei | 2 | evita memoria e banda senza limite |
| trascrizioni contemporanee | 2 | una per sessione, due gilde possono avanzare insieme |
| orchestrazioni di sessione | 10 | attendono soprattutto job esterni; il mix resta seriale |
| attesa lock SQLite | 10 s | assorbe brevi contese tra gateway e worker |

`/health` espone code, sessioni attive, ritardo dell'event loop, memoria, disco e
stato del database. Gli allarmi operativi notificano cambiamenti critici senza
inviare lo stesso messaggio ogni minuto.

Il limite è per gilda, non per persona. Dopo l'ammissione il bot continua a
registrare anche se entrano altri partecipanti: non tronca la sessione e non
esclude nuove voci. Il numero reale di encoder FFmpeg resta nelle metriche e
serve a tarare il limite di gilde sulle abitudini effettive della community.

Il report tecnico di fine sessione viene caricato nel bucket recordings come
`logs/report-<session-id>.json` e allegato alla mail operativa. Oltre ai dati
storici, registra separatamente gateway e worker, durata della sola registrazione,
partecipanti iniziali, picco di encoder FFmpeg, gilde concorrenti e peggior
ritardo dell'event loop. I report di capacità non salvano ID degli utenti. I
rebuild amministrativi non sono prove di capacità e non vanno
mescolati alle sessioni reali nell'analisi.

Ogni campione viene prima aggiunto anche a un checkpoint JSONL in
`data/capacity-metrics/`, sul volume persistente. Un crash può perdere al massimo
il campione ancora in scrittura, non l'intera sessione: al recovery i checkpoint
di gateway e worker vengono riuniti. Vengono cancellati soltanto dopo che il JSON
completo è stato caricato nel bucket.

### Misura del 4 settembre 2026

Letti dal bucket di produzione i due report tecnici successivi alla baseline
(`logs/report-ac0b7ff3….json`, 27 agosto, e `logs/report-cc8a3417….json`,
1 settembre), entrambi con 5 parlanti, 5 encoder e **una** gilda. La macchina è
una A1 da 4 vCPU arm64 e 23,9 GB.

| Fase | CPU host mediana | p95 | max | load max | lag gateway |
|---|---:|---:|---:|---:|---:|
| registrazione 27 ago (142 min) | 5,6% | 8,4% | 23,0% | 0,70 | 10 ms |
| registrazione 1 set (121 min) | 5,0% | 8,2% | 15,0% | 0,87 | 2 ms |
| processing (mix + upload + IA) | 0,5–0,8% | 32% | 51,6% | 1,96 | 37 ms |

Tradotto in core: un tavolo da cinque voci costa **0,2–0,34 core**, circa 1% di
macchina per parlante. Il worker è occupato **12–18 minuti per sessione** e per
il resto sta fermo (mediana 0,02–0,03 core, aspetta il PC del tavolo e il
provider), con un picco di **1,7–2,1 core** — che non è un mix capace di usare
due core, ma un ffmpeg a thread singolo più gli upload di Node.

Decisioni prese su questi numeri:

- `MAX_CONCURRENT_RECORDING_GUILDS` **da 2 a 3**. Il terzo tavolo aggiunge ~0,3
  core a una macchina il cui momento peggiore mai registrato è 51,6% con nessuno
  che registrava.
- worker **da 3 core a 1** (`cpus: '1.0'`). Non serve che il mix sia veloce,
  serve che finisca: il tetto raddoppia la durata della raffica e lascia tre core
  agli encoder dal vivo qualunque cosa stia facendo il worker. `cpu_shares: 256`
  continua a decidere chi vince un core conteso — le due cose non sono
  intercambiabili.
- timeout ffmpeg del mixer **da 10 a 30 minuti**. È una guardia contro un
  processo piantato, non una scadenza per uno lento: con un core condiviso uno
  stem lungo impiega di più per progetto, e un timeout è un SIGKILL e un master
  perso. Il lock BullMQ attorno si rinnova ogni 30s e non guarda la durata.
  Le due sonde audio (`Audio probe` 60s, `Voice probe` 120s) restano come sono:
  falliscono in sicurezza, un `null` vale «trascrivila lo stesso».

**Quello che ancora non sappiamo.** In nessuno dei due report esiste una
finestra da 30 secondi con registrazione e processing insieme, e
`maxConcurrentRecordingGuilds` vale 1 in entrambi: la somma «due registrazioni +
un mix ≈ 60% della macchina» è aritmetica su misure separate, non
un'osservazione. Il primo report che mostri due o tre gilde insieme va letto su
un numero solo, il **lag dell'event loop del gateway**: la decodifica Opus di
ogni parlante avviene dentro Node, quindi il costo scala coi parlanti e satura
un thread solo molto prima della CPU host. Sotto i 500 ms si può guardare al
quarto tavolo; il resto (CPU, RAM, disco) ha margine per molto di più.

Se un giorno servisse un limite più onesto: il costo è dei **parlanti**, non
delle gilde — un tavolo da dieci voci pesa quanto due da cinque — quindi il
controllo giusto sarebbe un tetto sugli encoder totali. Oggi non serve.

### Misurare la saturazione dell'event loop

Il numero che decide il quarto tavolo non è la CPU host, è il thread solo del
gateway: ogni pacchetto vocale viene decifrato e decodificato **dentro quel
thread** prima di arrivare a ffmpeg (`recorder.ts`, catena
`decrypt → prism.opus.Decoder → SilenceInjector → ffmpeg`), quindi quattro tavoli
da cinque sono venti decoder in un thread solo. Quando satura non si vede un
grafico brutto: si vedono buchi nell'audio di qualcuno.

**Come si misura adesso** (`src/services/eventLoopMetrics.ts`, solo `perf_hooks`,
nessuna dipendenza nuova):

- `monitorEventLoopDelay` — istogramma campionato da libuv: p50/p99/max della
  finestra. Sostituisce, come base delle criticità, il campione singolo da 1s che
  teneva solo l'ultimo valore e per il quale un blocco da 400 ms tra due letture
  di `/health` non era mai esistito.
- `performance.eventLoopUtilization()` — la frazione di tempo in cui il loop ha
  lavorato, 0 fermo, 1 saturo. È l'unico numero che si estrapola: cinque encoder
  a 0,08 dicono quanto costeranno venti.

Finiscono in `/health` (campo `eventLoop`, criticità su `p99 > 500ms` e
`utilization > 0.7`) e in ogni `CapacitySample` del report di sessione
(`eventLoopP99Ms`, `eventLoopMaxMs`, `eventLoopUtilization`). Accanto, il report
sul bucket porta ora `audioIntegrity`: drift e millisecondi di silenzio iniettato
aggregati dalle diagnostiche per segmento che il recorder scriveva già e che
finivano solo nell'allegato alla mail. Sono le due metà della stessa domanda —
quanto era carico il thread, e se il carico è costato audio a qualcuno.

> Dettaglio pagato sul campo: **`histogram.reset()` perde il campione che lo
> attraversa.** Un blocco da 200 ms subito dopo un reset torna come 11 ms — il
> pavimento della risoluzione — mentre lo stesso blocco su un istogramma mai
> resettato torna come 203 ms. Per questo ogni finestra apre un istogramma nuovo
> invece di azzerare quello vecchio. E l'istogramma va abilitato **un giro di
> loop prima** del blocco che deve misurare, altrimenti il suo timer non è
> ancora partito.

### La sonda di saturazione

`npm run infra:probe-event-loop` (`src/scripts/event-loop-saturation-probe.ts`)
ricostruisce la catena per parlante e la alimenta con un frame Opus vero ogni
20 ms, salendo di gradino: 5, 10, 15, 20, 25, 30 encoder (20 = quattro tavoli da
cinque). Parlano tutti insieme per tutto il gradino — un tavolo vero è più
silenzioso, di proposito: quello che decide un limite è il caso peggiore.

Il segnale da leggere per primo è **il silenzio iniettato**. `SilenceInjector`
scrive silenzio quando l'audio scritto resta indietro di più di 100 ms
dall'orologio; nella sonda i pacchetti arrivano su cadenza perfetta e senza rete
in mezzo, quindi ogni millisecondo iniettato è il loop che non ce l'ha fatta —
un buco in una registrazione, riprodotto apposta e contato.

Criteri per gradino: loop p99 < 100 ms, max < 500 ms, ELU < 0,70, silenzio
iniettato 0 ms, drift p95 entro i 100 ms di tolleranza. La sonda esce diversa da
zero al primo gradino che ne sfonda uno e dice quale.

Due trappole già pagate, per chi la modifica: la cadenza si tiene su scadenza
assoluta e non con `setInterval(20)` — quest'ultimo perde qualche punto
percentuale per giro e faceva iniettare 300 ms di silenzio per parlante ogni
dieci secondi **a macchina scarica**, cioè misurava sé stesso; e il p50
dell'istogramma si appoggia sui 10 ms della risoluzione quando il loop dorme tra
un timer e l'altro, quindi il pavimento è quello e non un lag.

**Dove gira**: sulla VM, con il workflow `probe-prod-event-loop.yml`
(`workflow_dispatch`), in un container usa e getta dall'immagine di produzione,
sul servizio `dnd-bot` per ereditare il profilo del gateway e non il core singolo
del worker. Si rifiuta di partire se `/health` non dice `activeRecordings: 0`:
satura apposta ciò che misura, e quel thread è condiviso.

Limite dichiarato: è un processo nuovo accanto al gateway vero, quindi non
contiene il websocket di discord.js, l'API e le scritture SQLite. È un
**pavimento** del costo del percorso audio, non il totale.

### Esito della rampa, 4 settembre 2026

Eseguita sulla VM di produzione a macchina scarica (`/health` con
`eventLoop.utilization = 0.001`), in un container usa e getta dall'immagine di
produzione. Ogni parlante trasmette **senza mai smettere** per tutto il gradino:
un tavolo vero ne vale **uno o due**, non cinque, perché Discord manda pacchetti
solo mentre qualcuno parla e la sottoscrizione chiude dopo dieci secondi di
silenzio. (Questo numero è stato corretto il 5 settembre 2026 — vedi «La
conversione tavolo → parlanti» più sotto: il «due o tre» che c'era prima era
derivato da due misure che lo spostamento della catena ha reso obsolete.)

La prima passata girò **senza la catena di filtri** e misurava quindi la macchina
sbagliata: `highpass,afftdn,loudnorm` gira per ogni stream ed è sei volte il
resto del costo host. Entrambe le tabelle restano, perché la differenza fra le
due è la misura di quanto costa la catena.

**Con i filtri, cioè come gira in produzione:**

| parlanti | ELU | loop p99 | loop max | silenzio iniettato | CPU host |
|---:|---:|---:|---:|---:|---:|
| 5 | 0,04 | 11,6 ms | 12,7 ms | 0 | 10,1% |
| 10 | 0,07 | 11,9 ms | 14,7 ms | 0 | 18,7% |
| 15 | 0,10 | 12,1 ms | 15,9 ms | 0 | 27,3% |
| 20 | 0,14 | 13,5 ms | 31,2 ms | 0 | 38,0% |
| 25 | 0,18 | 15,1 ms | 34,3 ms | 0 | 45,8% |
| 30 | 0,24 | 19,0 ms | 213 ms | 0 | 54,5% |

**Il vincolo si è spostato.** Senza filtri il thread reggeva 30 parlanti al 9% di
CPU host; con i filtri gli stessi 30 parlanti costano il 54,5% della macchina, e
la CPU stretta comincia a tornare indietro sul loop — il p99 sale da 11 a 19 ms e
il max arriva a 213, mentre senza filtri restava piatto. Non è più l'event loop a
decidere: è `afftdn` moltiplicato per il numero di stream.

Incrocio utile: la produzione misurava 5,6% di CPU host per un tavolo intero con
parlato realistico; a 1,8% per parlante continuo, quel tavolo vale ~3 parlanti
continui.

⚠️ **Questo incrocio è scaduto il 5 settembre 2026.** Entrambi i suoi termini —
il 5,6% del tavolo e l'1,8% per parlante — furono misurati con la catena di
filtri dentro l'acquisizione, che non ci gira più. Un rapporto ricavato da due
misure obsolete non è un dato. Vedi «La conversione tavolo → parlanti».

**Senza filtri** (stessa macchina, stessa sonda, `PROBE_FILTERS=off`), per
isolare il costo del solo thread:

| parlanti | pacchetti/s | ELU | loop p99 | loop max | silenzio iniettato | CPU host |
|---:|---:|---:|---:|---:|---:|---:|
| 5 | 250 | 0,03 | 11,4 ms | 12,4 ms | 0 | 2,4% |
| 10 | 500 | 0,06 | 11,3 ms | 12,9 ms | 0 | 3,5% |
| 15 | 750 | 0,09 | 11,4 ms | 15,1 ms | 0 | 4,9% |
| **20** | 1000 | **0,11** | 11,6 ms | 36,3 ms | **0** | 6,2% |
| 25 | 1250 | 0,14 | 11,4 ms | 37,5 ms | 0 | 7,5% |
| **30** | 1500 | **0,17** | 11,7 ms | 81,7 ms | **0** | 9% |
| 40 | 2000 | 0,22 | 11,7 ms | 283 ms | 6.020 ms | 11,7% |
| 60 | 3000 | 0,32 | 11,7 ms | 405 ms | 8.840 ms | 17% |
| 80 | 4000 | 0,42 | 12,2 ms | 73 ms | 6.240 ms | 22,4% |
| 120 | 6000 | 0,62 | 13,4 ms | 292 ms | 16.380 ms | 32,1% |

**Il tetto pulito è 30 parlanti — sei tavoli da cinque.** Fino a lì non si perde
un millisecondo di audio, e l'utilizzo del loop cresce lineare a ~0,0057 per
parlante: venti parlanti, cioè quattro tavoli che parlano tutti insieme in
continuazione, stanno allo 0,11 di un thread contro una soglia di 0,70.

**Quello che si rompe per primo non è l'utilization**: a 120 parlanti è ancora
0,62, sotto soglia, ma il `max` del ritardo schizza a 283–405 ms e sono quelle
stalle isolate a far scrivere silenzio. Un ELU medio tranquillo non è una prova
di salute: la coda della distribuzione lo è.

**E la stalla è all'avvio, non a regime.** Rilanciando il gradino da 40 lungo il
triplo (180 s) il silenzio iniettato passa da 6.020 a 7.460 ms invece di
triplicare: il grosso è una botta sola, quaranta `spawn` di ffmpeg in fila che
bloccano il thread. In produzione gli encoder nascono quando qualcuno inizia a
parlare, sparpagliati, non quaranta insieme — quindi il numero della sonda a 40 è
più pessimista del vero.

**Dove la sonda sottostima invece.** A cinque parlanti misura 2,4% di CPU host,
la produzione ne misurava 5,6%: mancano il websocket di discord.js, l'API, le
scritture SQLite e soprattutto la catena di filtri vera
(`highpass,afftdn,loudnorm`, con `afftdn` che è la parte cara — ma è lavoro di
ffmpeg, fuori dal thread). Per la CPU host vale il tasso di produzione, ~1,1% per
parlante: trenta parlanti ≈ 33% della macchina. Per l'event loop, che è la
risorsa in discussione, la sonda è fedele.

### Dove si è deciso di fermarsi: cinque tavoli

`MAX_CONCURRENT_RECORDING_GUILDS` è 5 dal 4 settembre 2026. La tabella qui sotto
usa la conversione di allora (~3 parlanti per tavolo), da leggere con la
correzione del 5 settembre in mente: al divisore 1,5 in uso gli stessi tavoli
pesano la metà di quanto dice.

A ~3 parlanti
continui per tavolo:

| tavoli | parlanti equivalenti | ELU | CPU host mediana | p95 | + worker (1 core) |
|---:|---:|---:|---:|---:|---:|
| 3 | ~9 | 0,07 | 17% | 25% | 42-50% |
| 5 | ~15 | 0,11 | 28% | 42% | 53-67% |
| 6 | ~18 | 0,13 | 34% | 50% | 59-75% |

L'event loop non è il vincolo a nessuno di questi livelli — a cinque tavoli sta
al 11% di un thread contro una soglia del 70%. Quello che si consuma è la CPU
host della catena di filtri, e il margine che conta è quello che resta quando il
worker sta mixando: a cinque tavoli il picco è ~67%, a sei ~75%.

Il tetto tecnico è più alto (30 parlanti continui passano ancora tutti i criteri,
e il primo silenzio iniettato arriva a 40). Ci si ferma prima perché il costo di
sbagliare non è simmetrico: una coda che drena piano si recupera, un buco
nell'audio di una sessione no.

Resta vero che il costo è dei parlanti e non delle gilde — un tavolo da dieci
voci pesa quanto due da cinque — quindi il limite onesto, il giorno che servisse,
è un tetto sugli encoder totali in `src/state/sessionState.ts`. Con i numeri di
oggi non serve: nessun tavolo reale ha mai avuto dieci microfoni aperti.

## La catena di filtri è uscita dall'acquisizione (5 settembre 2026)

`highpass=f=80,afftdn=nf=-25:tn=1,loudnorm` girava dal vivo, un ffmpeg per
parlante, dentro `recorder.ts`. La tabella qui sopra dice quanto costava: **30
parlanti continui sono il 54,5% della macchina con la catena e il 9% senza**.
Era l'83% del costo di un parlante, ed era il motivo del tetto a cinque tavoli.

Niente nell'acquisizione ha bisogno di audio pulito. Ne hanno bisogno la
trascrizione — che su questa istanza è un **batch Gemini** sottomesso a fine
sessione, non una chiamata per chunk — e il mix scaricabile. Entrambi vivono nel
worker. La cattura scrive il FLAC grezzo, e la catena gira lì per segmento,
esattamente dove veniva applicata prima.

**Cosa è identico e cosa no, misurato.** FLAC è lossless, quindi verrebbe da dire
che spostare la catena non cambi nulla: vero a metà. `highpass,afftdn` su un
segmento dà un risultato identico bit per bit. **`loudnorm` no**: in passata
unica è un normalizzatore dinamico il cui stato segue il framing dell'ingresso, e
il PCM grezzo non è framato come un FLAC decodificato. Due strade sulla stessa
sonda da sei secondi sono uscite a **3 dB** di distanza — stesso target,
inviluppo diverso.

Per lo stesso motivo il mix applica la catena **intera per input** e non
normalizza la somma: normalizzare l'uscita di `amix` suona più ordinato ed è un
prodotto diverso, perché la passata per segmento è anche ciò che pareggia un
giocatore piano contro uno forte.

I filtri arrivano **prima** delle sonde di `audioConvert.ts`: le soglie di
`isBelowSpeechFloor` e `probeVoicing` sono state misurate su frammenti già
filtrati, e giudicare il grezzo con quelle scarterebbe parlato vero.

**Il costo si è spostato, non è sparito.** A 200 sessioni settimanali sono ~91
core-ora di filtri sopra i 40-60 di mixaggio, contro i 168 che un core ha in una
settimana. Perciò il worker sale da uno a **tre** core — non quattro: uno resta
irraggiungibile perché gli encoder del gateway abbiano sempre dove girare — e
`services/audioWorkSlot.ts` lo fa scendere a una passata sola nel momento in cui
un tavolo inizia a registrare. È l'unico dei tre meccanismi che reagisce a cosa
sta facendo il gateway adesso: un cgroup limita chi è già partito, non lo fa
tornare indietro. Se Redis non risponde il limite è uno.

**Come si ricostruisce cosa ha fatto il worker.** Ogni passata audio scrive una
riga in `audio_diagnostics/session_<id>_workslot.jsonl` — la cartella è montata
in **entrambi** i container, quindi il worker scrive e il gateway legge:

| campo | a cosa serve |
|---|---|
| `waitedMs` | quanto ha aspettato uno slot: è il numero che mostra la contesa |
| `ranMs` | quanto è durata la passata ffmpeg |
| `activeRecordings` | quante gilde registravano **in quell'istante** |
| `limit` / `inFlight` | slot concessi e passate già in corso |
| `kind` / `file` | `clean` per segmento, `mix` per il master |

`activeRecordings` e `inFlight` sono ciò che rende **unibili due sessioni
diverse**: il file è per sessione, ma la domanda interessante è incrociata («tre
sessioni stavano filtrando e poi un tavolo ha iniziato a registrare»), e si
risponde dai timestamp. Il riassunto (`summarizeWorkSlot`) finisce sia
nell'allegato JSON della mail sia — ed è lì che conta — nel report sul bucket,
**accanto ai campioni di CPU degli stessi minuti**, che è l'unico posto dove i
due si possono confrontare.

La coppia da leggere per prima è `maxWaitedMs` con `passesWhileRecording`: una
sessione che ha aspettato a lungo con zero passate durante una registrazione era
in coda dietro **altre sessioni**, non dietro un microfono — problema diverso,
rimedio diverso.

### La rampa dopo lo spostamento, 5 settembre 2026

Stessa macchina, stessa sonda, container usa e getta dall'immagine di produzione,
macchina scarica (load 0,22). `PROBE_FILTERS=off`, che da oggi **è** come gira
l'acquisizione — il default della sonda è stato girato per questo.

| parlanti | pkt/s | ELU | loop p50/p99/max | silenzio | RSS | CPU host |
|---:|---:|---:|---|---:|---:|---:|
| 5 | 250 | 0,03 | 10,38/11,37/12,24 | 0 | 67 MB | 2,4% |
| 10 | 500 | 0,06 | 10,39/11,24/14,86 | 0 | 78 MB | 3,7% |
| 15 | 750 | 0,08 | 10,29/11,37/17,61 | 0 | 87 MB | 4,7% |
| 20 | 1000 | 0,10 | 10,24/11,39/37,03 | 0 | 88 MB | 5,9% |
| 25 | 1250 | 0,13 | 10,34/11,58/53,41 | 0 | 101 MB | 7,2% |
| **30** | 1500 | 0,15 | 10,31/11,58/57,67 | **0** | 103 MB | **8,3%** |
| **40** | 2000 | 0,20 | 10,26/11,66/68,22 | **0** | 132 MB | 10,8% |
| 60 | 3000 | 0,30 | 10,26/11,85/131,92 | 2.600 ms | 135 MB | 15,7% ✗ |

**Il confronto che decide: gli stessi 30 parlanti sono passati dal 54,5% della
macchina all'8,3%.** Sei volte e mezzo, ed è esattamente la catena di filtri che
non gira più nel gateway. Il loop ha anche smesso di degradare — a 30 parlanti il
`max` era 213 ms, ora è 57.

Il gradino più alto che regge pulito è **40 parlanti**, cioè ~13 tavoli da
cinque; il ginocchio è a 60.

**Una differenza che non so spiegare, e va detta.** Il 4 settembre, sempre
`PROBE_FILTERS=off`, a 40 parlanti la sonda iniettava 6.020 ms; oggi zero, e a 60
ne inietta 2.600 invece di 8.840. Entrambe le passate erano senza filtri, quindi
la differenza **non** è lo spostamento della catena: può essere lo stato della
macchina o varianza fra due giri. Due misure allo stesso gradino, una che inietta
e una no, sono un confine — non un tetto stabile.

**Cosa questa rampa NON dice.** La sonda è un pavimento: non modella il websocket
di discord.js, l'API né SQLite (2,4% per cinque parlanti qui contro 5,6% per un
tavolo solo in produzione). E ha girato con il worker fermo, mentre da oggi il
worker può prendere tre core — `audioWorkSlot` lo riporta a una passata sola
quando qualcuno registra, ma una passata di `afftdn` è circa un core e al picco
va sommata.

**Cosa manca ancora.** Il protocollo chiede sessioni reali: una gilda, poi due, poi tre, con i criteri
elencati più sotto. **Finché non girano, `MAX_CONCURRENT_RECORDING_GUILDS` resta
5.** Il salto che i numeri consentirebbero è di un ordine di grandezza, non di un
gradino, ed è esattamente la situazione in cui il passaggio 2→3 prese la
scorciatoia che questo documento registra.

Da provare, e dimezzerebbe il lavoro rimandato: il commento in
`silenceInjector.ts` dice che la catena nacque per **il mix**, non per la
trascrizione. Se Gemini trascrive il grezzo altrettanto bene, il filtro prima del
batch non serve. Stessa sessione, stesso modello, batch con e senza filtro,
confronto delle trascrizioni.

### Due domande diverse: quanti parlanti reggi, e quanti ne fai partire insieme

Misurato per sbaglio il 5 settembre 2026, provando a ripetere la rampa
partendo direttamente dal gradino interessante invece di salirci:

| avvio | 30 parlanti | 40 parlanti |
|---|---:|---:|
| **a freddo** (30 `spawn` insieme) | **4.640 ms iniettati** ✗ | 2.320 ms ✗ |
| **graduale** (5→10→…→30) | 0 | 0 |

Stessa macchina, stessa sonda, a venti minuti di distanza. Il `driftP95` a −177 ms
nel primo caso dice cos'è: un transitorio d'avvio, non un regime. È lo stesso
meccanismo che la rampa del 4 settembre aveva già visto al gradino 40 e
attribuito ai «quaranta `spawn` di ffmpeg in fila che bloccano il thread».

**Conseguenza sul metodo:** una rampa che parte dal gradino che interessa misura
la partenza a freddo, non la capacità. I gradini vanno saliti.

**Conseguenza sull'esercizio:** in produzione gli encoder nascono quando qualcuno
inizia a parlare, sparpagliati su minuti — tranne in un caso, **il riavvio del bot
con sessioni attive**, quando le sottoscrizioni si riaprono tutte insieme. È lì
che questo numero conta, e dice che la finestra fragile è il riavvio, non il
regime. Con otto tavoli sarebbe una partenza da ~12-16 encoder insieme; con
venti, da ~30, che è il gradino che ha iniettato 4.640 ms.

Un deploy durante una serata di gioco è già sconsigliato per altri motivi. Questa
misura dice che è anche il momento in cui l'audio si perde davvero.

## Sette rampe, e il gradino che regge sempre (5 settembre 2026)

Una rampa sola non basta a fissare un limite di produzione, e questo documento
lo ha già pagato: il 4 settembre 40 parlanti iniettavano 6.020 ms, il 5 mattina
gli stessi 40 ne iniettavano zero. Cinque passate consecutive, più i due giri
precedenti, dicono perché.

`max` del loop / silenzio iniettato, per passata:

| gradino | grad1 | grad2 | grad3 | grad4 | grad5 | tenuta |
|---:|---|---|---|---|---|---|
| 20 | 42/0 | 31/0 | 16/0 | 25/0 | 26/0 | 5/5 |
| 25 | 35/0 | 94/0 | 38/0 | 25/0 | 32/0 | 5/5 |
| **30** | 35/0 | 65/0 | 113/0 | 120/0 | 24/0 | **5/5** |
| 40 | 81/0 | 134/**3320** | 88/**200** | 95/**300** | 124/0 | 2/5 |
| 60 | 24/0 | 139/**4920** | 85/0 | 157/0 | 92/**400** | 3/5 |

Su tutte e sette le rampe graduali mai eseguite: **30 parlanti è pulito 7 volte
su 7**, 40 lo è 3 su 7, 60 lo è 4 su 7.

**Il ginocchio non è una soglia, sono stalli sporadici.** A 60 parlanti tre
passate su cinque sono pulite mentre a 40 solo due: non c'è un punto oltre il
quale si rompe, ci sono inciampi che capitano più spesso salendo. Per questo il
gradino da scegliere è quello dove *nessuna* passata inciampa, non quello dove
la media regge — e per questo una misura sola non decide niente.

**Una degradazione che non c'era.** A metà serie sembrava che la macchina
peggiorasse a passate consecutive: il `max` a 30 parlanti faceva 35 → 65 → 113 →
120. La quinta passata ha dato **24**, il valore più basso di tutti. Erano quattro
punti di rumore disposti in ordine. La CPU a 30 parlanti, che è la misura stabile,
è piatta su tutte e cinque: 8,4 / 8,5 / 8,6 / 8,7 / 8,5%.

**Perché quindici tavoli e non venti.** Trenta parlanti diviso 1,5 fa venti, ma
1,5 è il centro di un intervallo osservato di 1-2: una sera in cui i tavoli
stanno tutti in cima, venti tavoli sono quaranta parlanti, cioè il gradino che
fallisce quattro volte su sette. **Quindici tavoli restano dentro i trenta anche
al caso peggiore dell'intervallo** — è scelto lì, non sulla media, perché il
costo di sbagliare non è simmetrico: una coda che drena piano si recupera, un
buco nell'audio di una sessione no.

E resta fuori, come sempre, ciò che la sonda non modella — websocket di
discord.js, API, SQLite — più il core che il worker può prendere mentre si
registra. Il primo report di una serata con più tavoli veri, letto insieme alla
traccia `_workslot.jsonl`, è quello che dirà se il margine c'era davvero.

## La conversione tavolo → parlanti (corretta il 5 settembre 2026)

Tutta la capacità si decide su un rapporto: **quanti parlanti continui vale un
tavolo vero**. La sonda misura parlanti che non smettono mai; un tavolo alterna,
e Discord chiude la sottoscrizione dopo dieci secondi di silenzio.

Questo documento ha portato a lungo **2-3**. Non era un'osservazione: era
derivato da un incrocio — 5,6% di CPU host per un tavolo, 1,8% per parlante
continuo — e **entrambi i termini furono misurati con la catena di filtri dentro
l'acquisizione**. Dal 5 settembre la catena gira nel worker, quindi il numeratore
e il denominatore di quel rapporto non esistono più nella forma in cui furono
presi.

**Il valore corretto è 1-2 parlanti per tavolo**, e viene dall'osservazione di
tavoli reali da parte di chi li guarda giocare. Il divisore in uso è **1,5**, il
centro di quell'intervallo.

Vale la pena dire dove finisce il margine, perché 1,5 non è il caso peggiore:
scegliendo il centro invece del 2, **la prudenza non sta più nella conversione** e
deve venire per intero dagli altri due sconti — quello che la sonda non modella
(websocket di discord.js, API, SQLite) e il core che il worker può prendere
mentre si registra. Chi cambierà questo numero in futuro tenga presente che i tre
sconti non sono indipendenti: toglierne uno li scarica sugli altri due.

Cosa cambia, a parità di misure della rampa:

| conversione | 40 parlanti puliti valgono |
|---|---|
| vecchia (2-3 per tavolo) | 13-20 tavoli |
| caso peggiore (2 per tavolo) | 20 tavoli |
| **in uso (1,5 per tavolo)** | **~27 tavoli** |

Da rifare, e ora si può: l'incrocio va ricostruito da una sessione vera del nuovo
percorso, usando i `capacitySamples` del report insieme a `recordingMetrics`
(che porta già `maxFfmpegEncoders` e `maxConcurrentRecordingGuilds`). Finché non
c'è, il 2 è un'osservazione onesta e la vecchia derivazione è solo storia.

## Perché non Lambda/Functions adesso

Spostare il processing in una funzione non elimina il lavoro: aggiunge packaging
FFmpeg, storage intermedio, trasferimenti, cold start, limiti di durata e una
fattura proporzionale a memoria e tempo. Le sessioni possono durare ore e il
pipeline contiene attese e chiamate esterne; è un job durevole, non una funzione
breve. Sulla VM già disponibile, un worker isolato ottiene il vantaggio più
importante — non bloccare Discord — senza un nuovo costo fisso.

La funzione serverless potrà avere senso per singoli passi brevi e idempotenti,
misurati prima in produzione. Non deve orchestrare un'intera sessione e non deve
essere introdotta finché il worker gratuito ha coda accettabile.

## Strategia di scaling a costo minimo

### Baseline misurata

Il 13 agosto 2026 sono stati incrociati i report tecnici con OCI Monitoring a
risoluzione di un minuto e con il database di backup. Le tre registrazioni
reali disponibili avevano il profilo indicato dall'operatore, 4–5 parlanti:

| Registrazione | Parlanti | CPU VM media | CPU p95 | CPU max durante acquisizione |
|---|---:|---:|---:|---:|
| 17 giugno | 4 | 2,86% | 4,11% | 5,14% |
| 7 luglio | 5 | 3,08% | 4,34% | 5,21% |
| 21 luglio | 5 | 4,60% | 5,69% | 6,96% |

La sessione del 21 luglio ha poi eseguito Whisper locale per oltre dieci ore:
in quella fase OCI misurava 65,74% CPU media e 75,22% p95. Non rappresenta il
percorso attuale con trascrizione remota, ma dimostra perché il processing deve
restare isolato. Il valore CPU nelle vecchie mail (0,76% in quel caso) misurava
solo Node e non i processi figli; per il consumo host la fonte corretta è OCI o
il nuovo campo `systemCpuPercent`.

Questi dati dicono che due gilde sono un default prudenziale, non che il massimo
sia già noto. Non esistono ancora registrazioni concorrenti nel campione. Per il
dimensionamento assumiamo il profilo normale indicato dall'operatore, 4–5
parlanti; eventuali tavoli più grandi vengono osservati, non interrotti.

1. Mantenere i limiti iniziali e osservare `/health`, tempi di coda e rifiuti.
2. Provare tre gilde contemporanee sulla VM reale. Alzare il limite solo se non
   ci sono buchi audio, event-loop lag sostenuto, pressione disco o errori DB.
3. Se cresce soltanto la coda, lasciarla drenare: il processing non deve sottrarre
   risorse alla registrazione.
4. Se le donazioni coprono un costo ricorrente, spostare prima il worker su una
   piccola VM dedicata. Questo passaggio richiede anche PostgreSQL e storage
   condiviso; non basta cambiare `PROCESS_ROLE`.
5. Aggiungere repliche/autoscaling solo dopo metriche che dimostrino quale fase
   satura. Il numero di worker deve restare esplicito e limitato, perché le API
   BYOK e gli upload hanno comunque quote.

La capacità non viene venduta: self-hosting e donazioni sono due modi distinti
di risolvere il limite. Il primo dà risorse dedicate sotto il controllo del
tavolo; le seconde aumentano, quando bastano, l'infrastruttura condivisa senza
corsie preferenziali.

### Protocollo per alzare il limite

Il default `2` è un limite prudenziale, non un benchmark certificato. Dopo il
deploy della diagnostica, eseguire sessioni controllate di almeno 30 minuti con
un numero realistico di parlanti: prima una gilda, poi due. Provare tre solo se
il gradino precedente soddisfa tutti questi criteri:

- nessun parlante atteso senza audio e nessun segmento FFmpeg troncato;
- nessun errore di upload, trascrizione o `SQLITE_BUSY`;
- ritardo event-loop del gateway sotto 500 ms e senza crescita progressiva;
- load medio sotto il numero di OCPU, almeno 2 GB di RAM e 5 GB di disco liberi;
- la coda drena dopo la registrazione senza peggiorare l'acquisizione.

Confrontare i JSON nel bucket con le metriche OCI nello stesso intervallo. Una
sola sessione breve o un picco OCI senza il relativo report non permette di
estrapolare il massimo.

Il passaggio a `3` del 4 settembre 2026 **non** ha seguito questo protocollo: le
due prove consecutive con due gilde non sono mai state eseguite, perché due
tavoli non hanno mai registrato insieme. È stato deciso sull'ordine di grandezza
— 0,3 core per tavolo su quattro core — e non su una prova di concorrenza. Il
quarto tavolo, quello sì, aspetta un report reale con tre gilde dentro.

## Crescita del database

Censito il 4 settembre 2026 con `npm run ops -- db-census`: **55,9 MB** per una
gilda, due campagne, 24 sessioni, 16.303 recordings, 450 frammenti. Due tabelle
erano il 91% del file, e in tutte e due c'era la stessa cosa scritta due volte.

| | prima | dopo | cosa era |
|---|---:|---:|---|
| `knowledge_fragments` | 35,1 MB | 5,9 MB | il vettore come BLOB (12 KB) **e** come testo (64 KB) |
| `recordings` | 15,8 MB | 7,6 MB | il grezzo di Whisper, che è già su bucket |
| **totale** | **55,9 MB** | **17,1 MB** | −69% |

Il duplicato dei vettori (`embedding_json`) era il ripiego di una conversione
finita da tempo; la migrazione in `schema.ts` lo droppa **solo dopo** aver
verificato che nessun frammento abbia un BLOB mancante o troncato — per quella
riga il testo sarebbe l'unico vettore rimasto, e la via d'uscita è
`npm run reindex_embeddings`, che lo ricalcola invece di copiarlo.

Il grezzo (`raw_transcription_text`) non è stato cancellato: è **uscito dal
database** verso `transcripts/<gilda>/<sessione>/transcript_raw.txt`, dove il
reporter lo carica già a ogni fine sessione. Il passaggio del janitor verifica
che il file ci sia — e se manca lo costruisce e lo carica — prima di svuotare la
colonna, e si ferma davanti a tre casi: sessione ancora in lavorazione, copia non
verificabile, storage giù. Segue `rawAudioRetentionDays` e lo switch del tavolo,
perché è la stessa cosa dell'audio grezzo: la versione non lavorata.

Controprova del passaggio in produzione: il janitor ha liberato **6,33 MB**,
esattamente i byte di grezzo che esistevano (misurati a 6,3273 MB prima di
toccare qualsiasi cosa), e i 450 vettori si decodificano tutti — 3072 dimensioni,
norma 1,0000.

Crescita attesa per sessione: da ~1,7 MB a **~0,45 MB**. Con cinque tavoli
settimanali fa ~110 MB l'anno invece di 400.

Da sapere per la prossima volta:

- `DROP COLUMN` e gli `UPDATE ... = NULL` **non restituiscono lo spazio**: le
  pagine finiscono nella freelist (qui 30,2 MB) e tornano solo con
  `npm run ops -- vacuum --apply`. Il VACUUM resta manuale perché riscrive il
  file intero e fa ripartire la replica Litestream da zero: è giusto dopo una
  migrazione, sbagliato come cron notturno.
- `/health` porta `database: {sizeMB, freeMB}`, che è il modo di accorgersi che
  ricresce senza entrare nella macchina.
- Restano fuori, con motivo: `recordings.filepath` (0,9 MB, ma lo legge la
  cancellazione dei dati di una persona), le righe `SKIPPED` senza testo (il
  mixer le legge per ritrovare i file), e i vettori a 768 dimensioni — sono
  Matryoshka, si troncano senza riaddestrare e varrebbero un altro −75% sui
  vettori, ma toccano la qualità del recupero e vanno misurati, non stimati.
- Una sessione vecchia (la #120) non ha alcun archivio sul bucket: il reporter
  non ci è mai arrivato. Non ha grezzo da salvare, quindi il passaggio l'ha
  saltata correttamente — ma è il promemoria che l'archivio non è garantito
  all'indietro.

## SQLite o PostgreSQL

Per una sola VM, **SQLite resta la scelta giusta**. Il carico applicativo è
piccolo, le transazioni sono brevi, WAL consente lettori durante una scrittura,
`busy_timeout` gestisce i due processi, e fuori host ci sono Litestream e gli
snapshot `db.backup()` del janitor. Servono entrambi: la replica può corrompersi
in silenzio se un writer muore a metà commit (litestream#1580), e un OOM del
worker è esattamente quel caso. `scripts/restore-db.sh litestream` ora la
controlla e la rifiuta; lo snapshot resta la strada sicura.
PostgreSQL oggi aggiungerebbe memoria, manutenzione e costo senza risolvere il
collo di bottiglia principale, che è audio/FFmpeg.

Eseguire periodicamente:

```bash
npm run infra:probe-sqlite
```

Il probe usa un database temporaneo, avvia più writer concorrenti e fallisce se
un lock supera il timeout o produce `SQLITE_BUSY`. Non sostituisce una prova end
to end sulla shape di produzione, ma rende visibile una regressione del profilo
di contesa senza toccare dati reali.

Migrare a PostgreSQL quando serve almeno una di queste proprietà:

- gateway e worker su host distinti;
- più gateway o alta disponibilità;
- errori `SQLITE_BUSY` persistenti sotto il carico ammesso;
- probe ripetutamente fallito sulla macchina target;
- backup o scritture SQLite che interferiscono con l'acquisizione audio.

La migrazione non è un cambio di URL: il codice usa `better-sqlite3` e SQL
SQLite in molti repository. Va trattata come progetto esplicito con adapter DB,
migrazione dati provata su una copia, doppia verifica dei conteggi e piano di
rollback. Fin quando i trigger sopra non scattano, rimandarla riduce sia rischio
sia costo.

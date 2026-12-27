# Self-hosting

Guida a far girare Lestapenna sul proprio server. Se cerchi invece *perché* il
progetto funziona in BYOK — ogni tavolo con le proprie chiavi, nessun ricavo per
chi lo ospita — parti da [«We make nothing from this»](../README.md#we-make-nothing-from-this)
nel README.

## Cosa serve

- Docker e Docker Compose
- Un bot Discord con il suo token ([portale sviluppatori](https://discord.com/developers/applications))
- Un bucket S3-compatibile **per ogni tavolo** — non per l'istanza. Da BYOB in
  poi registrazioni e immagini vanno sullo storage che ogni gilda collega dalla
  propria pagina impostazioni, e senza non si registra: non c'è bucket di
  ripiego. Se sei anche l'unico tavolo, ne colleghi uno e basta. Guida per chi
  non è tecnico: [BYOB-STORAGE.md](BYOB-STORAGE.md)
- Opzionale, e solo tuo: un bucket per i backup del database
  (`OCI_DB_BACKUP_BUCKET`) e uno per le segnalazioni
- **Almeno una chiave** OpenAI o Gemini, *oppure* un computer con Ollama e il
  server di trascrizione

Non serve un server potente: il lavoro pesante lo fanno i provider AI, o il PC
di ciascun tavolo. Il bot muove file e coordina. Un'istanza dedicata evita però
i limiti prudenziali del bot pubblico, che oggi accetta al massimo **due
registrazioni contemporanee in due gilde Discord**: la continuità reale dipende
sempre dalle risorse, dalla rete e dai backup che scegli tu.

## Avvio

```bash
git clone https://github.com/gabrieleligetta/lestapenna
cd lestapenna
cp .env.example .env
```

Compila `.env` — token Discord, Redis, storage. Poi la chiave della cassaforte,
che è l'unico segreto che deve stare lì:

```bash
npm install
npm run secrets:generate-key    # stampa una chiave: mettila in SECRETS_MASTER_KEY
npm run db:init                 # crea lo schema
docker compose up -d
```

Il compose di sviluppo mantiene tutto nel processo `dnd-bot` (`PROCESS_ROLE=all`)
per semplicità. Il compose di produzione separa invece due servizi costruiti
dalla stessa immagine:

- `dnd-bot` (`PROCESS_ROLE=gateway`) riceve Discord, registra l'audio, serve
  l'API e pubblica i risultati;
- `processing-worker` (`PROCESS_ROLE=worker`) miscela, carica, trascrive e avvia
  il lavoro IA in background.

Redis contiene le code durevoli. I due processi condividono i volumi SQLite e
degli artefatti. Se il worker rallenta o viene riavviato, la registrazione in
corso resta sul gateway e il lavoro accodato riparte; non viene più sospesa
l'intera coda quando una qualunque gilda registra.

Per una piccola istanza su una sola macchina, parti dai default e alzali solo
dopo una prova di carico:

```bash
MAX_CONCURRENT_RECORDING_GUILDS=2
MAX_PENDING_SESSIONS_PER_GUILD=2
MAX_CONCURRENT_UPLOADS=2
MIX_CONCURRENCY_LIMIT=1
AUDIO_WORKER_CONCURRENCY=2
SESSION_ORCHESTRATION_CONCURRENCY=10
SESSION_FINALIZATION_CONCURRENCY=1
SQLITE_BUSY_TIMEOUT_MS=10000
```

Il limite ammette o rifiuta una nuova gilda, non i singoli partecipanti: una
sessione accettata non viene troncata se qualcuno entra dopo. Il default è
dimensionato sul profilo tipico osservato di 4–5 parlanti per tavolo.
La trascrizione avanza un file alla volta per sessione, ma due gilde possono
trascrivere in parallelo; in questo modo il PC remoto di un tavolo resta stabile
senza costringere tutti gli altri ad aspettarlo.

Anche i timeout del ciclo registrazione → pubblicazione sono configurabili. I
default sono `SESSION_AUTO_LEAVE_MS=60000`, `SESSION_HARD_CAP_MS=36000000`,
`SESSION_SEGMENT_CLOSE_TIMEOUT_MS=60000`,
`SESSION_FILE_FINALIZE_TIMEOUT_MS=300000`,
`SESSION_COMPLETION_POLL_MS=10000`,
`SESSION_FINALIZATION_WAIT_TIMEOUT_MS=86400000` e
`SESSION_GPU_LEASE_TTL_MS=600000` e `SESSION_MACHINE_WAIT_MS=21600000` — le
sei ore che una sessione aspetta il PC del tavolo, se e' spento e non si puo'
accendere da remoto, prima di fermarsi e dirlo. Modificali come gruppo soltanto se il tuo
storage o il trascrittore hanno latenze note: ridurre il finalize timeout sotto
il tempo massimo del provider può lasciare una sessione correttamente accodata
ma non ancora pubblicabile.

### Aggiornare con le code drenate

La finalizzazione tiene un registro dei passi già completati (riassunto, dati,
RAG, archivio, pubblicazione, email) e riparte dal primo che manca. Il registro
nasce con la versione che lo introduce: una sessione **già in corso di
pubblicazione** durante l'aggiornamento non ne ha uno, e riprendendola potrebbe
ripubblicare il recap su Discord. Aggiorna quando non ci sono sessioni in coda —
`$sessione` sul tavolo, o la pagina di stato — oppure lascia finire quelle
aperte prima di riavviare.

Quando il limite è raggiunto il bot rifiuta una nuova registrazione con una
spiegazione, invece di accettarla rischiando discontinuità. Per nascondere nei
messaggi automatici il solo invito a donare usa `COMMUNITY_NUDGES=false`; il
link al codice e la spiegazione del limite restano informazioni operative.

## La cassaforte

Le chiavi AI dei tavoli **non stanno in `.env`**. Vivono cifrate in
`tenant_secrets`, in AES-256-GCM, con una sottochiave derivata per gilda e il
testo cifrato legato alla propria posizione. Il motivo è concreto: il database
SQLite viene replicato fuori host da Litestream, e un backup finito nelle mani
sbagliate non deve contenere una sola chiave leggibile.

### Custodire `SECRETS_MASTER_KEY`

⚠️ **Non nello stesso bucket della replica Litestream, e non sotto `data/`.**
Finirebbe nello stesso backup dei dati che protegge, il che la rende inutile.

⚠️ **Perderla significa perdere tutte le credenziali di tutti i tavoli.** Non è
recuperabile per costruzione: le righe restano, marcate `UNDECRYPTABLE`, e ogni
tavolo deve reinserire le proprie. Tienine una copia offline.

Se manca, l'applicazione parte lo stesso ma non accetta credenziali — e senza
credenziali nessun tavolo può usare l'IA. Non viene mai autogenerata su file:
un riavvio con volume effimero renderebbe ogni segreto indecifrabile per sempre,
senza spiegazione.

### Configurare un tavolo senza web app

Se fai girare solo il bot:

```bash
npm run secrets:set -- --guild <guildId> --key openai.apiKey
```

Il valore si digita quando richiesto, **non si passa come argomento**: finirebbe
nella cronologia della shell e nella lista processi.

Chiavi accettate: `openai.apiKey`, `gemini.apiKey`, `remoteWhisper.authToken`,
`remoteWhisper.shutdownToken`, e i segreti dei metodi di accensione.

### Ruotare la master key

```bash
# 1. genera la nuova
npm run secrets:generate-key

# 2. in ambiente, AFFIANCA senza sostituire:
#    SECRETS_MASTER_KEY=<vecchia>
#    SECRETS_MASTER_KEY_V2=<nuova>

# 3. ricifra tutto
npm run secrets:rotate

# 4. solo a rotazione completa, rimuovi la vecchia
```

Le righe che la chiave attiva non riesce ad aprire vengono **saltate e contate**,
mai riscritte alla cieca: una rotazione parziale si recupera rimettendo la
vecchia chiave, una distruttiva no.

### Venire dall'ambiente

Se hai una versione precedente con le chiavi in `.env`:

```bash
npm run secrets:import-env                  # elenca le gilde candidate
npm run secrets:import-env -- --guild 123   # importa in quella gilda
```

Le gilde vanno **nominate una per una, di proposito**: importare in tutte
ricostruirebbe la situazione che il BYOK esiste per chiudere, cioè un'unica
chiave che paga per chiunque. A importazione riuscita, **svuota le chiavi da
`.env`**: lì restano in chiaro, finiscono nei backup del volume e in
`docker inspect`.

## I link che il bot mostra

`$dona` e la riga che compare a inizio e fine sessione puntano, per impostazione
predefinita, al progetto originale: sono gli stessi link già pubblicati in
`.github/FUNDING.yml` e nel README, e quel comando parla di Lestapenna, non di
chi lo ospita.

Se fai un fork, `DONATION_URL` e `REPO_URL` sono tuoi da cambiare. Se non vuoi
chiedere niente a nessuno:

```bash
DONATION_URL=          # il link sparisce ovunque, `$dona` compreso
COMMUNITY_NUDGES=false # nessun messaggio propone più la donazione da solo
```

Con `COMMUNITY_NUDGES=false` restano solo i comandi digitati apposta: né la riga
dopo `$ascolta`/`$termina`, né il piè di pagina dei riassunti. Quando è attivo,
il promemoria compare **al massimo una volta ogni due settimane per server** —
un messaggio a ogni sessione non è un promemoria, è rumore.

La barra in fondo alla web app ha un terzo stato, che serve a chi il canale non
lo ha ancora aperto:

```bash
DONATION_ACTIVE=false  # il sostegno è nominato, ma il link non è cliccabile
```

Un profilo GitHub Sponsors non ancora pubblicato reindirizza al profilo utente:
il link si apre e non chiede niente, il che è peggio che non averlo. Con
`DONATION_ACTIVE=false` la voce resta visibile e inerte; la si accende quando la
pagina accetta davvero donazioni, senza toccare il codice. A `DONATION_URL`
vuoto la voce non compare affatto, indipendentemente da questo.

I canali sono **due, indipendenti**, ciascuno col proprio interruttore:

```bash
KOFI_URL=https://ko-fi.com/gabrieleligetta
KOFI_ACTIVE=true
```

Sono separati perché diventano pronti in momenti diversi — Ko-fi incassa appena
Stripe approva, GitHub Sponsors aspetta il profilo fiscale — e un flag solo
costringerebbe il canale già funzionante ad aspettare l'altro. Ogni pulsante
porta il marchio della sua piattaforma, così chi clicca sa dove sta andando
prima di andarci. Chi fa un fork e non vuole donazioni svuota entrambi gli URL:
la barra resta, senza pulsanti.

## Trascrizione

Ogni tavolo sceglie per sé, dalla propria pagina impostazioni:

- **il proprio computer**, con
  [`lesta-penna-ai-server`](https://github.com/gabrieleligetta/lesta-penna-ai-server)
  installato sopra — gratis;
- **un modello cloud** sulla propria chiave — circa $0,003 al minuto di audio.

Non c'è un motore dell'istanza, e non c'è ripiego automatico dall'uno all'altro:
passare da un PC spento a un modello a pagamento spenderebbe soldi che nessuno
ha autorizzato.

### Esporre il server di trascrizione

Se lo installi su una macchina tua, leggi prima la sezione sicurezza del
[suo README](https://github.com/gabrieleligetta/lesta-penna-ai-server).

`TRANSCRIBE_AUTH_TOKEN` resta facoltativo, e la ragione è che **la rete è già
un controllo di sicurezza**: su un tailnet WireGuard, con autenticazione per
dispositivo e nessuna porta esposta, la §5(c) dei Developer Terms di Discord
(«administrative, physical, and technical safeguards») è soddisfatta senza un
secondo lucchetto applicativo. Se invece l'host è raggiungibile in qualunque
altro modo, il token diventa necessario: lo stesso valore va messo sul bot come
`remoteWhisper.authToken` (impostazioni AI della gilda, o
`REMOTE_WHISPER_AUTH_TOKEN` in `.env` prima dell'import in cassaforte).
**Tailscale resta più sicuro di una porta aperta sul router.**

Quello che invece *non* era coperto da nessuna rete è che
`logs/transcription-history/` conservava le trascrizioni testuali **per sempre**,
in chiaro su disco: lì chi ha accesso alla macchina legge tutto, senza passare da
un endpoint. Ora scadono (vedi tabella).

Due altre variabili di conservazione, entrambe con default sensati:

| Variabile | Dove | Default | Cosa fa |
|---|---|---|---|
| `TRANSCRIPTION_HISTORY_RETENTION_DAYS` | server Whisper | `7` | Da quanti giorni lo storico di tuning conserva le trascrizioni verbatim su disco. `0` disattiva del tutto la scrittura del testo, tenendo solo le metriche. |
| `RAW_AUDIO_RETENTION_DAYS` | bot | `30` | **Il default**, per i tavoli che non hanno scelto il proprio. Dopo quanti giorni l'audio grezzo per-parlante viene cancellato dal bucket *della gilda*. `0` disattiva il passaggio a tempo e lascia solo quello per pressione di spazio. Ogni gilda può alzarlo, abbassarlo o spegnere del tutto la pulizia dalla propria pagina impostazioni: vedi [BYOB-STORAGE.md](BYOB-STORAGE.md). |

## Memoria della campagna

Gli embedding girano sull'Ollama del tavolo se ne ha uno, altrimenti sulla sua
chiave — sotto il centesimo per una campagna intera. Il modello **si fissa alla
prima indicizzazione** e cambiarlo richiede una reindicizzazione esplicita:
cambiare in silenzio renderebbe invisibile tutto ciò che la campagna ricorda.

Non c'è un nodo Ollama dell'istanza. Gli embedding di tutti sull'hardware
dell'operatore sono la stessa cosa di whisper.cpp sul server, tolto per la stessa
ragione.

## Manutenzione

```bash
docker compose logs -f dnd-bot processing-worker
npm run db:init                # riapplica lo schema, idempotente
npm run infra:probe-sqlite     # prova locale di contesa WAL, su DB temporaneo
```

Il database sta in un volume Docker (`lestapenna_db_data`), non in un bind mount.
Litestream lo replica in continuo se lo configuri: è il modo consigliato di
tenerne una copia, ma ricorda dove **non** va la master key.

SQLite resta la scelta consigliata finché gateway e worker vivono sulla stessa
macchina: WAL, transazioni brevi e `busy_timeout` gestiscono i due processi senza
aggiungere un servizio a pagamento o da amministrare. Non mettere il file su un
filesystem di rete. PostgreSQL diventa il passo corretto quando gateway e worker
devono stare su host diversi, serve alta disponibilità/multi-gateway, oppure il
probe e i log mostrano errori `SQLITE_BUSY` persistenti. I dettagli e le soglie
sono in [INFRASTRUCTURE.md](INFRASTRUCTURE.md).

I backup del database vogliono `OCI_DB_BACKUP_BUCKET` — lo usano sia la replica
Litestream sia lo snapshot notturno. **Non ha un default**: lasciato vuoto, il
backup viene semplicemente saltato (con una riga di log), perché un nome scritto
nel codice sarebbe il bucket di chi ha scritto il progetto, non il tuo.

## Aggiornare

```bash
git pull
docker compose build && docker compose up -d
```

Lo schema si applica da sé all'avvio: le migrazioni versionate partono al boot,
ognuna dopo uno snapshot in `data/backups/`.

I container girano come utente `node`, non come root. Il servizio `volume-owner`
di `docker-compose.prod.yml` sistema i proprietari di volumi e cartelle a ogni
`up`, quindi un'installazione che girava da root non chiede passaggi a mano:
basta fermare il bot prima dell'`up`, perché niente crei file mentre passano di
mano.

## Ripristinare il database

`scripts/restore-db.sh` ha due strade. `snapshot` è la prima da provare: la copia
atomica fatta ogni notte e a ogni avvio passa da SQLite. `litestream` arriva a
pochi secondi fa, ma controlla l'integrità e rifiuta il risultato se è rotto: un
processo ucciso a metà commit può lasciare una replica che si ripristina senza
errori in un file corrotto
([litestream#1580](https://github.com/benbjohnson/litestream/issues/1580), aperto,
presente anche nella 0.3). Per questo la replica non sostituisce lo snapshot.

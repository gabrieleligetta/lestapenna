# Generazione immagini con l'IA

> Stato: implementata; contratto multi-riferimento e multi-tag aggiornato il
> 13-08-2026. Provider supportati: OpenAI e Gemini.

## Obiettivo

I tre flussi devono differire solo per la provenienza delle parole, non per il
modo in cui immagini, controlli di scatto, costi e audit vengono gestiti:

| Modalità | Materiale testuale | Scheda dell'aspetto |
|---|---|---|
| `auto` | campagna | obbligatoria |
| `prompt` | descrizione dell'utente | non letta |
| `mixed` | campagna + descrizione, con la descrizione vincolante | obbligatoria |

`auto` e `mixed` non usano più la vecchia parafrasi di scheda/RAG come ripiego.
Senza una scheda dell'aspetto non esiste un'identità sufficientemente definita:
la richiesta si ferma prima del provider e invita ad analizzare o compilare il
soggetto. `prompt` resta disponibile e usa soltanto le parole della persona.

La scheda viene composta localmente e deterministicamente da `imagePrompt.ts`:
non c'è una chiamata testo da stimare o addebitare tra dossier e modello
immagine.

> **La stessa scheda alimenta anche la chat col Bardo.** Dal 2026-08-19
> `askBard` (`src/bard/rag/search.ts#collectProfileMentions`) inietta
> `entity_profile` — aspetto + personalità — nel contesto dell'agente per
> qualunque entità nominata nella domanda (npc, personaggio, luogo,
> artefatto), così una domanda sull'aspetto è risposta dalla scheda o per
> nulla, non parafrasata nell'inventario (bug "Astrid Foe": vedi
> `docs/ROADMAP.md`, sezione del 2026-08-19). `entity_key` è lo short_id per
> npc/luogo/artefatto e lo user_id per i PG.

## Contratto dei riferimenti

Ogni immagine selezionata porta un manifest provider-neutral:

```json
{
  "id": "media:…",
  "roles": ["subject_identity", "face", "clothing"],
  "instruction": "Mantieni il vestito, ma rendilo bianco.",
  "priority": 1
}
```

I tag ammessi sono:

- `whole_image` (esclusivo);
- `subject_identity`, `face`, `body`, `hair`;
- `clothing`, `armor_equipment`;
- `architecture`, `landscape`, `materials`;
- `form`, `ornament`, `wear`;
- `pose_composition`, `background`, `style`, `palette`.

La stessa immagine può avere più tag. `whole_image` non può essere combinato con
gli altri perché autorizza già l'intero contenuto visivo. L'indicazione libera è
facoltativa, lunga al massimo 300 caratteri, e serve anche per trasformazioni
come «usa questo vestiario, ma colorato di bianco».

**I tag offerti dipendono dal tipo di soggetto**, per la stessa ragione per cui
`APPEARANCE_FIELDS` è diviso per tipo: una rovina non ha capelli e una spada non
porta armatura. `REFERENCE_ROLES_BY_KIND` (`bard/imageReferences.ts`, rispecchiato
in `web/src/api/types.ts`) dice cosa proporre a persona, luogo e oggetto —
architettura, paesaggio e materiali per un luogo; forma, decori e usura per un
artefatto. È **un'offerta, non una validazione**: l'API continua ad accettare
qualunque tag noto, perché un'immagine catalogata prima può portarsi dietro un
tag che oggi il suo soggetto non proporrebbe più, e il suo contratto deve
continuare a valere. Un riferimento di campagna o di fazione, che può mostrare
qualsiasi cosa, li vede tutti.

`architecture` e `form` contano come tag d'identità (`IDENTITY_ROLES`): sono la
somiglianza di un edificio e di un oggetto come il volto lo è di una persona,
quindi chiedono la stessa fedeltà in ingresso e un modello che non sa
preservare l'identità li rifiuta prima di spendere.

L'ordine di risoluzione dei conflitti è fissato nel prompt inviato a entrambi i
provider:

1. indicazione specifica della singola immagine;
2. descrizione dell'utente e controlli di scatto;
3. scheda dell'aspetto;
4. comportamento predefinito del tag.

Tra due riferimenti che pretendono lo stesso ruolo vince quello con priorità più
alta (numero più basso), se le istruzioni non risolvono già il conflitto. Il
modello riceve anche il divieto esplicito di copiare proprietà non nominate dai
tag di quella foto.

## Default e override per generazione

I metadati sono catalogabili sia sulle immagini di riferimento permanenti sia
sulle immagini della galleria:

- campagna: default `style`;
- fazione: default `clothing` + `armor_equipment`;
- immagine dell'entità: default `subject_identity`;
- riferimento temporaneo: default `subject_identity`.

Ogni record conserva tag, indicazione libera e `auto_select`. Nel generatore i
riferimenti pertinenti vengono preselezionati, ma sono sempre visibili e
deselezionabili prima della conferma del costo. Tag, istruzione e priorità si
possono sovrascrivere per il singolo job senza cambiare i default catalogati.

Il tetto è **quello del modello, non nostro**. Per anni è stato sei per tutti, ed
era un numero nostro scambiato per uno loro: `gpt-image-*` accetta 16 immagini e
`gemini-3-pro-image` 14. Sei mordeva esattamente dove fa male — un party di
cinque più l'artefatto più la stanza fa sette — quindi i limiti veri stanno in
`imageModelCapabilities`, `MAX_REFERENCE_IMAGES` è solo la risposta prudente per
un modello di cui nessuno ha pubblicato il numero, e
`MAX_REFERENCE_IMAGES_CEILING` (16) è l'unico limite che il validatore di forma
può applicare prima di sapere quale modello è configurato.

E i budget d'identità sono **due**, non uno: Google dichiara cinque *persone*
accanto a sei *oggetti*, quindi contare una stanza e una spada contro i cinque del
party era aritmetica nostra che rifiutava una scena che il modello avrebbe
disegnato. `architecture` e `form` sono gli unici due tag inequivocabilmente
d'oggetto e vanno sul budget oggetti; gli altri cinque restano su quello persone —
un `subject_identity` su una spada spreca uno slot, che è la direzione giusta in
cui sbagliare.

Nessun adapter tronca la lista: un limite incompatibile produce un errore prima
della chiamata a pagamento.

## Menzioni `@` nel prompt, e le varianti

Nei modi `prompt` e `mixed` la descrizione può **puntare ai registri della
campagna**: si scrive `@` e si sceglie da un elenco. È il gesto di Discord, dove
questo bot vive già, quindi non va spiegato.

**Il token non contiene mai spazi.** `Nosocomio Ala Est` si scrive
`@Nosocomio_Ala_Est`; accenti pieghati, tutto ciò che non è lettera o cifra
diventa un underscore, e due soggetti omonimi si distinguono con la chiave in
coda (`promptMentions.ts#slug`). Il nome vero della campagna viene rimesso
**prima** che il modello legga, quindi il prompt dice comunque «Nosocomio Ala
Est». La ragione è banale e decisiva: un token che può contenere uno spazio
trasforma ogni spazio in una domanda — il nome è finito o no? — e ogni editor che
ci ha provato finisce per indovinare.

**Il puntatore non sta nel testo.** Il campo conserva la parola; `kind` e `key`
viaggiano accanto (`mentions: [{kind, key, display}]`). Rinominare un PNG dopo
non trasforma una richiesta salvata nella richiesta di qualcun altro, e un
`@Qualcosa` che nessuno ha scelto resta parole — colorato come «non
riconosciuto», così si vede mentre si scrive e non dopo aver pagato.

### Cosa porta una menzione

| Specie | Cosa dà al modello |
|---|---|
| `character`, `npc` | scheda dell'aspetto + il ritratto della sua scheda, tag `subject_identity` |
| `location` | scheda + immagine, tag `background` |
| `artifact` | scheda + immagine, tag `form` + `materials` |
| `monster` | scheda + immagine, tag `subject_identity` — come un PNG: dal 30-08-2026 il bestiario ha galleria, scheda d'aspetto e ritratto suoi |
| `faction` | il primo riferimento catalogato sotto la fazione, tag `clothing` + `armor_equipment` |
| `party` | si espande nei PG del tavolo, e si legge come l'elenco dei nomi |
| `look` | **una variante**: vedi sotto |

**Il bestiario è una specie disegnabile come le altre.** `entity_media` e
`entity_profile` elencavano quattro specie in un `CHECK`, e SQLite non ne altera
uno: le tabelle si ricostruiscono dal DDL canonico
(`schema.ts#rebuildSubjectTablesForMonsters`, che copia le colonne che vecchia e
nuova hanno in comune, così un database che ha saltato un `ALTER` non perde
righe). Anche `ai_job.target_type` accetta `monster`, perché un ritratto di
creatura è un lavoro come gli altri. La ragione è una frase del tavolo: «il party
combatte tre infetti fungini» vuole *le loro facce*, e una parafrasi non le dà.
Vocabolario dell'aspetto: quello delle **persone** — una creatura è un corpo con
un portamento; quello degli oggetti descriverebbe una sua statua.

**Il DM non è menzionabile, e non è nel `@party`.** `characters` tiene una riga
per ogni membro della campagna, master compreso — il roster lo porta apposta, ed
è giusto che la pagina del gruppo lo mostri — ma un'immagine del party non è
un'immagine di chi lo sta conducendo. Il test è quello che il party faction usa
da sempre: `class = 'dungeon master'` (`promptMentions.ts#isDungeonMaster`).

**L'elenco non è una pagina.** `GET /campaigns/:id/mentions` rispondeva con le
prime venti righe, e il browser lo scarica **una volta** e filtra ciò che ha in
mano: tutto quello che viene raccolto dopo — ogni luogo, ogni artefatto, ogni
creatura, e ogni PNG oltre il quindicesimo — era irraggiungibile. Un registro di
campagna è limitato da `PER_KIND_SCAN` per specie e deve arrivare intero; il
`q` resta per il giorno in cui un tavolo dimostrerà il contrario.

Le **parole** le porta chiunque sia nominato. Le **immagini** sono contate: si
assegnano finché il modello configurato ne regge, nell'ordine fisso *selezioni
manuali → persone → oggetti → luoghi → livree*. Chi resta fuori contribuisce solo
con la sua scheda, e **lo dice**: la stima restituisce `cast[]` con
`image | text | name-only`, mostrato sotto il campo prima della conferma di costo.

### Chi non ha una scheda viene analizzato prima

Nominare un soggetto la cui `entity_profile` è vuota — e che nessuno ha compilato
a mano — fa partire l'analisi dell'aspetto **dentro lo stesso job immagine**
(`EntityProfileService.analyseInto`), non come job separato: `ai_job` non ha
dipendenze fra righe e l'indice «un job attivo per bersaglio» farebbe accodare un
party di cinque dietro sé stesso. La spesa è loggata sul job che l'ha comprata,
ed è **compresa nella stima** (`appearance_analyses`).

### Varianti (`reference_preset`)

Una selezione di riferimenti si salva con un nome e resta legata al soggetto:
diventa una sua **variante**, menzionabile accanto a lui.

- `@Astrid_Foe` è la variante base: il ritratto che la sua scheda mostra;
- `@Astrid_Foe_in_pigiama` è una variante: **sostituisce** quelle immagini, non
  si somma ad esse — altrimenti il modello media l'armatura e il pigiama e non
  disegna né l'una né l'altro.

**Massimo tre immagini per variante**, ed è una regola di qualità prima che di
spazio: un mestiere per immagine, e una quarta che litiga con le altre tre
produce una variante più confusa, non più precisa. Una variante si prende tutta o
niente: metà variante è una richiesta che nessuno ha fatto.

Una variante può **mescolare** immagini già catalogate e immagini caricate lì per
lì: le seconde vengono promosse a `reference_image` permanenti al salvataggio
(scope `entity`, `auto_select = 0` — si applica per nome, non deve anche arrivare
già spuntata), perché un caricamento temporaneo viene cancellato entro l'ora e
una variante deve sopravvivergli.

## Scene: immagini della campagna senza proprietario

Una scena ha più soggetti e quindi **nessun proprietario**: «Remi trova Kishot
nel Nosocomio» non è un ritratto di Remi più di quanto lo sia della stanza, e
archiviarla sulla sua scheda ne farebbe un album di tutto ciò in cui è comparso.

Vive quindi in una pagina di campagna sua (`web/src/routes/ScenesPage.tsx`, voce
di menu **Scene**) e in tabelle sue:

- `campaign_media` — la scena, con le parole di chi l'ha chiesta e la richiesta
  intera congelata. **Non** `entity_media`: quella tabella è di ritratti, uno per
  soggetto di una specie precisa, e una scena non è di nessun soggetto;
  allargarla avrebbe costretto ogni query sui ritratti a cominciare escludendo
  le scene;
- `campaign_media_subject` — chi e cosa mostra, **una riga per soggetto**,
  derivata dalle menzioni della descrizione. Tabella e non colonna JSON perché
  l'unica domanda che le si fa — «tutte le immagini con Kishot» — è una join, e
  una galleria che la risolvesse leggendo un blob per riga smetterebbe di
  funzionare esattamente alla dimensione in cui una galleria serve.

Il job è `ai_job` di tipo `scene`, `target_type = 'campaign'` e `target_key`
diverso a ogni scena: l'indice «un job attivo per bersaglio» esiste per impedire
che due persone ridisegnino lo stesso ritratto insieme, e le scene di una
campagna non sono una cosa sola che si ridisegna.

**Quello che condivide col ritratto è tutto ciò che tocca i soldi.**
`ImageGenerationService.drawAndStore` è una sola: valida le capacità, carica i
byte, prende la GPU se il nodo è locale, disegna, registra la spesa, transcodifica
e scrive nel bucket — in quest'ordine. Cambia solo chi scrive il brief
(`buildScenePrompt` invece di `buildPortraitPrompt`), e quello non costa nulla.

`buildScenePrompt` si distingue **per ciò che manca**: nessun soggetto, quindi
nessuna scheda d'aspetto e nessun `NO_INVENTION_RULE`. Una scena *è* invenzione;
le uniche cose che devono sopravviverle sono i nomi che indica, e quelli arrivano
dallo stesso blocco `CAST` di un ritratto. Per questo pretende le parole di una
persona e senza rifiuta.

## Scene fedeli: la memoria del Bardo entra nel disegno

Una scena può essere **accaduta** o **inventata**, e sono due richieste diverse.
L'interruttore nel compositore lo dice — preselezionato su «accaduta» quando la
descrizione nomina qualcuno, perché una scena senza soggetti non ha niente da
cercare — e su «accaduta» il disegno passa da un agente che va a leggere com'è
andata davvero.

**Prima si guarda gratis.** `recordingRepository.searchTranscripts` è SQL puro:
nessun modello, nessuna credenziale. La stima cerca i nomi del cast (e gli alias,
perché Whisper storpia i nomi propri) nelle registrazioni della campagna e
risponde `records_found`. **Zero** significa che i registri non conoscono quel
momento: la ricerca non si compra, la modale lo dice prima di pagare, e
l'immagine nasce dalla sola descrizione — che è una scena immaginata, ed è
legittima.

**Poi si legge, e si cita.** `bard/agent/sceneBrief.ts` è la copia dichiarata di
`entityAppearance.ts`: stesso prompt puro, stesso vocabolario chiuso, stessa
regola strutturale — una riga esiste solo come `{ field, value, evidence }`, e
`normalizeSceneBrief` **scarta** ciò che non è citato, ciò che usa un campo fuori
vocabolario e ciò che parla di qualcuno che non è nell'inquadratura. Gira sulla
fase **analyst**, con `requiredTools: ['search_transcripts']`, fino a 6 turni e 8
chiamate di tool; oltre ai tool campaign-wide del Bardo ha
`read_transcript_around`, che è la stessa query con la finestra aperta (fino a
6000 caratteri) perché 700 bastano a *trovare* un momento e non a leggerlo.

**Due vocabolari, e la ragione della divisione.** `scene` (setting, light,
weather, time_of_day, staging, mood, focal_moment) diventa la sezione `MOMENT`;
`subjects` (action, pose, expression, state, wearing, carrying) finisce **sulla
riga del soggetto dentro `CAST`**, accanto al rimando alla sua immagine di
riferimento. È lì che atterrano «coperto di sangue» e «in pigiama»: lo *stato di
quella sera*, mentre volto, corporatura e capelli restano quelli della scheda e
del ritratto. Un tratto d'identità non ha un campo, di proposito.

**Il dialogo non finisce nell'immagine.** `NO_TEXT_RULE` vieta il testo nel
disegno, e una battuta dentro un prompt è un invito a disegnare un fumetto. Le
righe `dialogue` valgono come **prova** per un'espressione e diventano, al
massimo, «mid-sentence, speaking». Le parole restano nel record, non nel quadro.

**Compone il nostro codice, non il modello.** I valori sono suoi, le frasi sono
nostre (`renderSceneMoment`, `subjectMoments`), esattamente come
`renderAppearanceText`: una seconda passata generativa per «scriverlo meglio» è
una seconda occasione di aggiungere qualcosa che nessuno ha detto. Senza brief —
o con un brief che non ha trovato niente — `buildScenePrompt` produce **la stessa
identica stringa di prima**, ed è ciò che rende confrontabile un giro con i
registri e uno senza.

**Costo e fallimento.** L'agente gira dentro il job della scena e lo addebita lì
(`recordAgentSpend`, fase `scene`), come le analisi d'aspetto e per la stessa
ragione: `ai_job` non ha dipendenze fra righe. Se fallisce, **la scena non
fallisce**: si disegna senza brief. Il brief con le sue prove resta in
`campaign_media.generation_request_json`, e da lì la galleria mostra da quali
sessioni viene l'immagine.

**Cosa dice il settore.** DALL·E 3 fa riscrivere ogni prompt a un LLM, Promptist
e TIPO misurano il guadagno dell'espansione, e la guida ufficiale di Gemini 3 Pro
Image chiede un *production brief* narrativo invece di una lista di parole
chiave. I multi-agente per storyboard (StoryAgent 2411.04925, AniMaker
2506.10540, CANVAS 2604.13452) usano un **Director** che scrive lo storyboard con
le immagini di riferimento. Quello che **non** si fa qui è il ciclo
disegna→critica→ridisegna (Idea2Img): migliora, ma ogni iterazione è un'altra
immagine pagata.

## Le varianti vivono sulla scheda del soggetto

Una variante (`reference_preset`) è una selezione **delle immagini di quel
soggetto**: esiste perché esiste Astrid, e altrove non vuol dire niente. Si
creano, si correggono e si cancellano quindi nel pannello immagini della sua
scheda (`web/src/components/EntityLooks.tsx` + `LookEditor.tsx`), sotto la
galleria, con accanto il token che risponde in una descrizione
(`@Astrid_Foe_in_pigiama`).

Ci è passata in mezzo una pagina di campagna che le elencava tutte, ed era la
risposta sbagliata alla domanda giusta: erano invisibili dentro un'azione a
pagamento, ma metterle tutte insieme le allontanava dall'unica cosa di cui sono
una variante. La `<select>` che le applica, nel pannello di generazione, offre
**solo quelle di quel soggetto**: una salvata altrove arriverebbe nominando
immagini che quel pannello non può raggiungere.

`LookEditor` non spende niente — è per questo che può stare fuori da un'azione a
pagamento. Le immagini caricate lì passano per `references/one-time` e vengono
promosse a `reference_image` permanenti al salvataggio, così una variante può
mescolare immagini già catalogate e immagini caricate per lei.

Nel comporre una **scena** non c'è nessuna selezione salvata da applicare: una
variante appartiene a un soggetto, e una scena i suoi soggetti li nomina.
Scrivere `@Astrid_Foe_in_pigiama` è l'unico modo che dice anche **quale** delle
persone nell'immagine la indossa.

## Compatibilità dei provider

La matrice vive in un solo punto, `src/bard/imageReferences.ts`, ed è usata da
stima, enqueue, runner e adapter.

| Provider/modello | Riferimenti | Vincoli applicativi |
|---|---:|---|
| OpenAI `gpt-image-2` | sì | fino a 16 (quanto documenta `images.edit`); fedeltà input alta automatica, quindi `input_fidelity` viene omesso |
| OpenAI `gpt-image-1`, `gpt-image-1.5` | sì | fino a 16; `input_fidelity: high` quando è richiesto volto/identità |
| OpenAI `gpt-image-1-mini` | sì | fino a 16; niente parametro di fedeltà |
| Gemini 3 Pro Image | sì | fino a 14; massimo 5 riferimenti d'**identità di persona**, 6 di **oggetto**, 3 di stile |
| Gemini 3.1 Flash Image | sì | fino a 6; massimo 4 riferimenti d'identità |
| Gemini 2.5 Flash Image | sì | massimo 3 |
| Gemini 3.1 Flash Lite Image | parziale | niente conservazione dell'identità |
| Imagen e modelli sconosciuti | no | la richiesta con riferimenti viene rifiutata |

OpenAI riceve le immagini tramite `images.edit`; senza riferimenti resta su
`images.generate`. Gemini riceve coppie testo + `inlineData`, una per immagine,
seguite dal prompt completo. Vedi la documentazione ufficiale:
[OpenAI image generation](https://developers.openai.com/api/docs/guides/image-generation)
e [Gemini image generation](https://ai.google.dev/gemini-api/docs/image-generation).

La matrice è volutamente conservativa per i modelli sconosciuti: una richiesta
pagata non deve essere l'esperimento che scopre che un riferimento è stato
ignorato.

## Persistenza, privacy e audit

Il job congela il manifest completo (`id`, scope, etichetta, tag, istruzione,
priorità), non soltanto gli id. La galleria conserva anche l'intera richiesta in
`entity_media.generation_request_json`: modalità, parole dell'utente, scatto e
manifest. Riaprendo un'immagine generata, la UI ripristina questa richiesta; i
riferimenti temporanei scaduti non vengono riutilizzati.

Le immagini «solo per questa generazione» non vivono più in una `Map` di
processo. Vengono trasformate, salvate nel media storage e registrate in
`image_reference_scratch`. **La loro unità di vita è il ritratto, non la singola
chiamata al provider**: «Genera di nuovo» è il click normale dopo aver guardato
un'anteprima, e finché lo scratch era monouso quel pulsante moriva sulla stima —
prima di qualsiasi conferma — con `Selected reference scratch:… is unavailable`.
Quindi `job_id` indica il job che le sta usando (un nuovo tentativo le rileva) e
la cancellazione avviene **quando l'utente tiene o scarta l'immagine**
(`commit`/`discard` chiamano `releaseScratch`, che tocca solo le righe ancora
intestate a quel job: scartare un'anteprima non deve sfilare i byte al tentativo
in corso). Se il job fallisce nessuno deciderà mai: la riga resta per il
ritentativo ma con la scadenza riportata a 30 minuti
(`holdScratchAfterFailure`). Il janitor rimuove scaduti, upload abbandonati e
residui di un processo interrotto; se l'object store non risponde la riga rimane
come puntatore per il tentativo successivo. Le procedure di cancellazione
utente/campagna/guild includono anche questi oggetti.

Lato interfaccia la stessa regola: dopo «Tieni» o «Scarta» il pannello dimentica
gli scratch (non sono più selezionabili, perché sul server non esistono più) e
«Scarta» dà una conferma esplicita — l'azione riporta il pannello com'era, e il
silenzio si legge come un pulsante rotto.

Un riferimento selezionato che manca, è scaduto o non è leggibile produce
`error_kind = reference` prima del provider. Non viene mai saltato in silenzio e
non viene addebitata un'immagine diversa da quella confermata.

## Stima e costo effettivo

La SPA usa `POST …/image/generate/estimate` con la bozza completa. In questo
modo la conferma include numero e costo stimato dei riferimenti e intercetta i
limiti del modello configurato. Il vecchio `GET ?mode=` resta come stima grezza
compatibile durante il rollout; `reference_ids` resta leggibile, ma il nuovo
campo `references` ha precedenza.

Il costo effettivo somma il prezzo dell'immagine e gli eventuali token input
riportati dal provider. Una tariffa sconosciuta resta `null`, mai zero.

## Dove vive

| Pezzo | File |
|---|---|
| Tag, normalizzazione, precedenza e capability matrix | `src/bard/imageReferences.ts` |
| Adapter OpenAI/Gemini | `src/bard/llm/image.ts` |
| Tre modalità, blocco `CAST` e dossier obbligatorio | `src/bard/imagePrompt.ts` |
| Elenco delle menzioni, token senza spazi, varianti menzionabili | `src/bard/promptMentions.ts` |
| Scene: stima, job, commit, galleria | `src/api/campaigns/scenes.service.ts` + `scenes.controller.ts` |
| Scene: tabelle e soggetti | `campaign_media`, `campaign_media_subject` in `src/db/schema.ts` |
| Pagina delle scene | `web/src/routes/ScenesPage.tsx` |
| Brief della scena dai registri | `src/bard/agent/sceneBrief.ts` |
| Varianti sulla scheda del soggetto | `web/src/components/{EntityLooks,LookEditor}.tsx` |
| Risoluzione del cast, budget delle immagini, blocco `CAST` | `src/bard/promptCast.ts` |
| Righe della scheda d'aspetto (`describeFromDossier`) | `src/bard/entityFacts.ts` |
| Varianti salvate | `src/db/repositories/ReferencePresetRepository.ts` |
| Campo con menzioni, colori per specie, elenco su `@` | `web/src/components/MentionTextarea.tsx` |
| Snapshot, caricamento e scratch lifecycle | `src/api/campaigns/referenceImages.service.ts` |
| Stima, job, manifest e commit | `src/api/campaigns/imageGeneration.service.ts` |
| Tabelle e migrazioni additive | `src/db/schema.ts` |
| Picker e audit del manifest | `web/src/components/EntityImageGenerator.tsx` |
| Inquadrature, foglio di riferimento, default per specie | `src/bard/imageShot.ts` |
| Default catalogati | `ReferenceImagesPanel.tsx`, `EntityMediaManager.tsx` |
| Lettura sola-visualizzazione dal bot (miniatura + galleria a bottoni Avanti/Indietro su `$npc`/`$atlas`/`$artifact`/`$whoami`, generazione resta solo web) | `src/commands/utils/entityPortrait.ts` |

## Verifiche essenziali

```bash
npm run build
npx jest tests/unit/bard/imageGeneration.test.ts \
  tests/unit/bard/imageReferences.test.ts \
  tests/unit/bard/imagePrompt.test.ts \
  tests/unit/bard/imageShot.test.ts \
  tests/unit/bard/promptCast.test.ts \
  tests/unit/db/entity_media_gallery.test.ts \
  tests/unit/saas/imageGeneration.test.ts --runInBand
npm run openapi:generate
cd web
npm run api:types
npm run build
npm test -- --run src/components/EntityImageGenerator.test.tsx
```

I test dedicati coprono multi-tag, esclusività di `whole_image`, priorità,
limiti per modello, contratto inviato a Gemini, `images.edit` e fedeltà OpenAI,
dossier obbligatorio, persistenza della richiesta e picker preselezionato. Su
menzioni e varianti: espansione del party, nessuno seduto due volte, ordine di
assegnazione delle immagini quando gli slot non bastano, il fatto che una
selezione manuale non viene mai sfrattata, una variante presa tutta o niente, e
il token scritto senza spazi.

## Cosa tiene in piedi l'identità in una scena (misurato, 2026-09-11)

Sedici generazioni con `gemini-3-pro-image` sulla stessa scena di produzione —
Frattura che colpisce Kanuii con la lanterna — confrontando ogni volta il
risultato con le due reference vere. Immagini e prompt interi in
`test-artifacts/scene-identity/`, script `draw.js` rilanciabile.

**La reference decide più del prompt.** Kanuii ha un ritratto a figura intera,
frontale, luce piatta, fondo neutro: non ha sbagliato una volta su sedici.
Frattura aveva un dipinto scuro di tre quarti di spalle con la testa illeggibile:
si è perso ogni volta che l'inquadratura lo portava vicino — una volta cavaliere
in armatura, una volta umanoide nero liscio. Generando dalla sua stessa reference
un **character sheet a tre viste** su fondo neutro e usando quello, ha retto anche
in primo piano. È ciò che dice anche Google per questo modello: reference chiare
e illuminate, e una sola immagine frontale non basta.

**Le parole che dicono cosa un soggetto è proteggono l'identità.** Togliere il
dossier dalle righe del CAST (fatto il 2026-09-11 e rientrato lo stesso giorno)
ha trasformato un minotauro dal pelo grigio in un umano con le corna nella stessa
veste. Toglierne di più — via anche l'azione dei resoconti — ha peggiorato ancora.
In un ritratto vale il contrario: lì dossier e immagine descrivono la stessa
faccia e il modello ne fa la media, quindi lì il dossier resta soppresso.

**La regola d'identità va dentro il blocco vincolante, non sopra.** Con
«la richiesta qui sotto è vincolante» in cima, chiedere la schiena di un soggetto
in primo piano viene letto come permesso di ridisegnarlo. La frase che dice cosa
il blocco *non* sceglie — «non sceglie come appare nessuno» — è ciò che ha
fermato la deriva.

**Ordine del prompt.** La guida di Google per questo modello mette l'istruzione
di relazione accanto alle reference e prima dello scenario; noi avevamo il
contratto in fondo a tutto. Il prompt di scena ora apre con l'operazione e con
cosa sono le immagini allegate.

**Come si scrive la richiesta** — questo vale per il DM, non per il codice:

- **Niente negazioni.** «non inginocchiato» disegna un inginocchiato. Dire cosa
  c'è, non cosa non c'è.
- **Destra e sinistra il modello le scambia**: indicare il lato rispetto alla
  scena («il braccio dal lato di Frattura»), mai rispetto al corpo.
- **Regia sì, anatomia no.** Più parole la richiesta spende sul *corpo* di un
  soggetto, più quel soggetto viene ridisegnato: una frase in più sul braccio è
  bastata a cambiare specie all'altro personaggio. Camera, blocco e azione stanno
  alla richiesta; com'è fatto qualcuno sta alla sua immagine.
- **Le proporzioni si dicono col bordo del fotogramma**, non in metri: «3 metri
  contro 2» non si vede, «le corna di Kanuii arrivano alla clavicola di Frattura
  e i palchi di Frattura escono dal bordo alto» sì.
- **Gli oggetti si misurano su un pezzo di corpo**: «una lanterna a mano, non più
  grande della testa di Kanuii» invece di lasciarla scalare a piacere.
- **Una posa impossibile va detta per destinazione**, non per angolo: «il gomito
  piegato al contrario» non è una forma; «l'avambraccio si ripiega verso la
  spalla e il pugno finisce accanto all'ascella» lo è.
- **Il prompt ha un budget.** Ogni clausola aggiunta si mangia l'attenzione delle
  precedenti: la versione che ha finalmente reso l'altezza ha perso il braccio
  rotto, quella che ha reso il braccio ha perso la scala. Cinque cose in ordine di
  importanza, corte, battono dieci.

### Gemini contro OpenAI sulla stessa scena (2026-09-11)

Diciotto giri su `gemini-3-pro-image` hanno portato identità, scala e braccio
rotto, ma non il colpo: la lanterna restava *appoggiata*. Lo stesso prompt su
`gpt-image-2.5-sunburst` ha reso al primo colpo ciò che a Gemini non è mai
riuscito — la testa dell'arma ferma contro l'arto, catena tesa, detriti e sangue
proiettati dal punto d'impatto, scia dell'arco dietro. Confronto in
`test-artifacts/scene-identity/out-best2-sheet.png` (Gemini) contro
`out-openai-flail2.png` (OpenAI).

Due cose imparate scrivendo quel prompt, che valgono per qualsiasi modello:

- **un'arma in catena non è un oggetto premuto.** «Il pugno e la lanterna sono lo
  stesso punto» compra il contatto e distrugge l'arma: quello che la rende un
  mazzafrusto è la catena *estesa*, la testa a un avambraccio oltre le nocche.
  Ma «alla fine dell'arco» disegna il seguito del colpo, con la testa già oltre
  il corpo e solo il sangue a dire che è successo qualcosa. La formula che
  funziona è: la testa è **arrivata e ferma** contro l'arto, tutto il resto della
  scena è ancora in movimento;
- **un arto colpito si piega dalla parte del colpo.** Preso dall'esterno,
  l'avambraccio collassa verso la propria pancia, non verso la propria spalla.

Il modello di OpenAI **non** accetta `input_fidelity` (400
`invalid_input_fidelity_model`): decide da sé, ed è il comportamento che
`automatic-high` già descrive in `imageModelCapabilities`.

### Quattro provider sulla stessa scena (2026-09-11)

Stesso prompt, stesse due reference, stessa scena di produzione. Immagini e
script in `test-artifacts/scene-identity/` (`draw.js`, `draw-openai.js`,
`draw-xai.js`, `draw-bfl.js`).

| Modello | Identità | Regia lunga | Interazione fisica | Moderazione |
|---|---|---|---|---|
| `gpt-image-2.5-sunburst` | ottima | ottima | **sì** | mai intervenuta |
| `gemini-3-pro-image` | buona | ottima | mai arrivata | mai intervenuta in 19 chiamate |
| `grok-imagine-image-2.0` | scarsa | no | ottima | mai intervenuta |
| `flux-2-pro-preview` | scarsa | no | non provata | **rifiuta: `Violence`** |

Tre conclusioni che cambiano come si sceglie un modello immagini qui.

**Gli autoregressivi leggono la regia, i diffusion no.** Gemini e gpt-image
seguono duemila token di inquadratura, scala e posa. Grok Imagine e FLUX.2 sono
diffusion: il loro encoder di testo prende i concetti forti — mazzafrusto,
sangue, impatto — e scarta camera, proporzioni e frattura. Con Grok il prompt
lungo ha prodotto proporzioni invertite; quello corto le ha raddrizzate ma ha
perso il personaggio. Non è un difetto di prompting che si aggiusta scrivendo
meglio: è l'architettura.

**La moderazione è una proprietà del provider, non del contenuto.** Gemini non ha
bloccato nulla in diciannove chiamate, sonda con osso esposto compresa, e lo
dichiara: un blocco arriverebbe come `finishReason: IMAGE_SAFETY` o
`promptFeedback.blockReason`. FLUX.2 rifiuta una scena di combattimento con
ferita al primo colpo. Per un prodotto che disegna gli scontri di un tavolo,
questo è un criterio di esclusione prima della qualità.

**Le reference numerate sono la convenzione di FLUX.** Lì le immagini si citano
nel testo come «image 1», «image 2»; senza, il modello non sa quale sia chi.
`input_image`, `input_image_2`, … fino a dieci, e la risposta è asincrona: si
interroga il `polling_url` restituito, mai uno ricostruito a mano.

### Più di due soggetti: il travaso di attributi (2026-09-11)

Scena di prova: tre PNG e un luogo, quattro reference, sull'altare della Caverna
del Fiume Sotterraneo. Su FLUX.2 il primo tentativo ha prodotto un'immagine
bellissima e sbagliata: il brute era sparito, i suoi palchi di fiamma verde erano
finiti sulla figura incappucciata al centro, e la sua lanterna era stata data a
due personaggi diversi. Non è perdita di identità — è **travaso di attributi fra
soggetti**, il modo di fallire tipico quando i soggetti sono più di due.

Ciò che lo chiude, verificato al secondo tentativo:

- **una posizione per ciascuno** («al centro la figura di image 1, a sinistra
  quella di image 2, a destra quella di image 3»), perché senza un posto il
  modello non ha dove tenerli separati;
- **la disambiguazione in negativo sugli attributi contesi**: «non ha palchi, non
  ha lanterna, non ha bastone». È l'unica negazione che paga, perché nomina un
  oggetto che esiste altrove nel fotogramma invece di una posa che non esiste;
- **la scala ancorata al bordo**, come nelle scene a due: palchi al bordo alto,
  teste degli altri al petto.

Da notare per il prodotto: nel job originale del tavolo le altezze arrivavano
`undefined` e la riga della scala non veniva emessa — è la ragione delle
proporzioni sbagliate lamentate dal DM. Le altezze erano già in `entity_profile`
(3 metri, 2, 2): la riga è arrivata con il deploy del 2026-09-11, quindi quella
scena rifatta oggi si comporta già diversamente.

### La scala si dice in due modi diversi, secondo l'inquadratura

Il trucco che ha salvato il duello — «i palchi arrivano al bordo alto del
fotogramma, le corna dell'altro alla sua clavicola» — **impone** un'inquadratura
stretta, perché lega l'altezza ai bordi. Chiesto lo stesso su una scena in campo
lungo ha continuato a produrre primi piani, cioè l'opposto del `framing: wide`
richiesto dal DM.

In campo lungo la scala va detta come rapporto fra i soggetti più un'ancora
d'ambiente («è una volta e mezza gli altri due»; «ciascuno non più alto di un
quinto dell'immagine»), e l'inquadratura come distanza dalla camera («la camera
è arretrata oltre il fiume, l'altare sta nella media distanza»). Due regole, non
una: quale usare lo decide il `framing`.

### Una reference di luogo viene copiata, non usata, se non la si traduce

Nella prova in campo lungo, Gemini ha ricalcato la reference del luogo quasi uno
a uno — stessa scalinata, stesso fiume, stessa disposizione delle terrazze — e ha
ridotto i tre personaggi a figurine sbagliate. È esattamente il fallimento che
`promptCast.ts#withoutBorrowedFrame` esiste per impedire, traducendo
`subject_identity` su un luogo in `architecture, materials, landscape`: lo script
di prova bypassa quel contratto e passa la foto grezza, e il difetto è
ricomparso. Vale come conferma indipendente di quella scelta.

### Gli stessi quattro modelli sulla scena in campo lungo

Tre PNG e un luogo sull'altare della Caverna del Fiume Sotterraneo, stesso prompt
e stesse reference (`out-*-altare*.png`):

1. **gpt-image-2.5-sunburst** — l'unico che tiene insieme ambiente e identità:
   rovine fitte, funghi giganti, e i tre distinti e riconoscibili sull'altare;
2. **grok-imagine-image-2.0** — il più atmosferico, identità discrete. Nota di
   integrazione: il campo `image` accetta una lista di data-URI **solo con
   esattamente due elementi** (una sola risponde «expected struct ImageUrl», tre
   danno un errore su `file_id`, una stringa nuda è rifiutata). Con più reference
   la via che funziona è comporle in **un unico foglio a riquadri** e descrivere
   nel prompt cosa sta in ciascuno;
3. **gemini-3-pro-image** — il più fedele al luogo, al prezzo dei personaggi;
4. **flux-2-pro** — la pittura più bella, i personaggi più fragili.

Sommato al duello, `gpt-image-2.5-sunburst` vince in entrambi gli scenari, ed è
un provider che il codice già supporta: non serve aggiungerne altri. **Il default
resta `gemini-3-pro-image`**: il limite misurato — in diciannove chiamate il colpo
non arriva mai — è un fatto scritto qui, non una promessa fatta all'utente, e chi
vuole l'altro lo configura.

## Cosa è cambiato nel codice il 2026-09-11, e perché

Tre dei difetti misurati sopra non erano del modello: erano cose che **il nostro
prompt chiedeva**. Le prove servivano a trovarle; qui c'è cosa è stato fatto.

### Il taglio lo chiedevamo noi

`promptCast.ts#placements` emetteva, per ogni scena con due o più figure, «It
stands nearest the camera, large in the frame **and cut by its edge**» — e la
emetteva anche quando il DM aveva scelto `framing: wide`. Insieme alla clausola di
profondità di `SCENE_DIRECTION` («soggetti sovrapposti, NOT all the same size»)
non c'era **una sola riga del prompt dalla parte dell'inquadratura richiesta**: è
la ragione per cui un campo lungo tornava in primo piano con le teste fuori dal
fotogramma.

Ora `castSection` riceve `wideShot` da `buildScenePrompt` e, quando è vero: la
banda di testa dice «the largest of them in the frame and whole within it», e la
clausola di profondità tiene i due pezzi che hanno funzionato («NOT in a row»,
«NOT evenly spaced») aggiungendo lo spazio sopra il più alto.

Quello che **non** è stato aggiunto è una clausola «tutti visibili e
riconoscibili». Era già stata provata (`docs/scene-2k/README.md`): riportava
dentro chi era sparito e faceva **evaporare l'azione**, perché litigava con
«grande e tagliato dal bordo» invece di toglierlo. Si rimuove la contraddizione,
non ci si costruisce sopra una regola.

### La scala si dice due volte, in due forme

`scaleLine` emetteva solo le cifre — «Frattura 3 meters, Kanuii 2 metres» — che è
esattamente la forma misurata come inefficace. Le cifre **restano** (un rapporto
dice che uno è una volta e mezza l'altro e niente sul fatto che siano entrambi
giganti, e l'assoluto è ciò che li misura contro una porta), e accanto arriva il
rapporto più un'ancora, scelta dall'inquadratura:

- stretta o non richiesta → l'ancora al bordo che ha salvato il duello;
- `wide` → frazione dell'immagine più camera arretrata.

Sotto il 5% di differenza non si dice niente: una frase spesa lì è una frase tolta
a tutte quelle dopo.

### Una posizione per ciascuno

L'ultima banda diceva «to one side of the centre», che non è un posto: due
soggetti che la ricevevano entrambi non avevano dove essere tenuti separati, ed è
lì che i palchi di uno finiscono sull'altro. Ogni banda nomina ora un lato suo.

### Il ritratto nella forma che la scheda renderizza davvero

La card di una persona è 4:5 con `object-fit: cover`, e a Gemini si chiedeva
**3:4**: ogni ritratto perdeva in silenzio circa il 6% dell'altezza, sopra e
sotto, dopo essere stato pagato. Ora `GEMINI_ASPECT_RATIO.portrait` è `4:5`.
**Su OpenAI non c'è un 4:5** (`images` offre 1024x1536, cioè 2:3) e il ritratto
continua a perdere circa il 17% nello slot: è una proprietà del provider, scritta
qui invece che nascosta.

## Il foglio di riferimento (`framing: 'sheet'`)

L'intervento con il miglior rapporto valore/lavoro di tutta la sessione, e la sua
forma è la parte interessante: **non è una modalità nuova**. `mode`
(auto/prompt/mixed) dice da dove vengono le parole; un foglio è una decisione su
*come si scatta la foto*, cioè esattamente ciò che `imageShot.ts` è. Trattarlo
come un'inquadratura gli fa ereditare gratis stima, `AiCostIndicator`,
`AiCostConfirmationModal`, riga in `ai_usage_log`, `ai_job`, campanella e
anteprima/tieni/scarta: nessun endpoint, nessun tipo di job, nessun percorso di
costo in più.

- **Tre frasi, una per specie**, per la stessa ragione per cui `FRAMINGS_BY_KIND`
  è diviso. Persona: lo stesso soggetto tre volte su fondo neutro piatto — figura
  intera frontale, di tre quarti, di spalle. Oggetto: fronte, retro, e uno studio
  ravvicinato della lavorazione. Luogo: **studi separati, non una veduta** — una
  veduta è un'inquadratura composta, ed è ciò che `withoutBorrowedFrame` e
  `centreSquare` esistono per impedire a un modello di ricalcare arco per arco.
  Un foglio di dettagli non si può copiare come inquadratura perché non lo è —
  ed è anche la ragione per cui `collectChosen` **non** applica `centreSquare` a
  un foglio: il quadrato centrale esiste per togliere un'inquadratura, e un
  foglio non ne ha una da togliere, mentre squadrarlo butterebbe via due studi
  su tre.
- **Posa, luce e sfondo vengono ignorati** con `sheet`: il foglio li porta già, e
  lasciarli liberi permetterebbe di chiedere una reference a lume di candela.
- **Sempre landscape** e sempre alla tela grande: tre viste dentro uno slot 4:5,
  o a 1K, danno a ciascuna un terzo dei pixel che una faccia richiede.
- **`entity_media.is_reference_sheet`** lo marca al commit. La card non cambia —
  una nuova immagine non diventa mai `is_primary`.

E l'ultimo passo, che è il motivo di tutto: `promptCast.ts#pictureOf` chiede
`getForEntity(..., { preferSheet: true })`, quindi **una scena disegna il soggetto
dal suo foglio** quando ne ha uno. È l'**unico** chiamante che lo passa: card,
elenchi e miniature del bot continuano a mostrare il ritratto, che è ciò per cui
esistono. Resta sostituibile a mano — il picker elenca tutta la galleria e ogni
riferimento è deselezionabile prima della conferma del costo.

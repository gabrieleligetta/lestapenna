# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Gli utenti principali sono i membri di tavoli GDR che usano Discord e hanno
Lestapenna installato nel proprio server. Accedono con lo stesso account Discord
con cui giocano per ritrovare le campagne a cui partecipano, leggere ciò che è
successo e interrogare la memoria del loro mondo.

Gli amministratori del server e chi gestisce la campagna hanno inoltre il
compito di completare la configurazione, collegare provider IA e archiviazione,
gestire campagne e partecipanti e risolvere eventuali stati degradati. I
permessi di gestione di Discord restano il confine per le operazioni riservate.

## Product Purpose

La web app è il luogo in cui una sessione GDR registrata su Discord diventa una
memoria consultabile. Permette di configurare il tavolo, sfogliare campagne e
sessioni, leggere cronache e trascrizioni, ascoltare l'audio disponibile,
consultare personaggi, luoghi, fazioni, quest e altri elementi del mondo, e
parlare con il Bardo usando la storia reale della campagna.

Il successo consiste nel far ritrovare e comprendere con facilità ciò che è
accaduto al tavolo, mantenendo trasparenti configurazione, costi, provenienza dei
dati e stato dei lavori IA.

## Positioning

Non è un campaign manager generico: organizza automaticamente la memoria a
partire dalle sessioni realmente giocate e registrate su Discord. Cronaca,
trascrizione, audio, entità del mondo e conversazioni con il Bardo restano
collegati alla stessa storia, mentre provider IA e archiviazione appartengono al
tavolo e non a un abbonamento Lestapenna.

## Operating Context

L'utente entra tramite Discord, sceglie uno dei server in cui il bot è
installato e poi una campagna. La configurazione iniziale è divisa fra ciò che
appartiene al server — credenziali, archiviazione e computer remoto — e ciò che
appartiene alla singola campagna — mondo, partecipanti e impostazioni IA.

Durante l'uso ordinario la web app serve come archivio di sessione, diario della
campagna e strumento di consultazione. I lavori IA sono asincroni e possono
richiedere revisione, essere ritentati o interrompersi per limiti del provider,
credito, configurazione o storage. Quando una risorsa essenziale è degradata, i
dati già prodotti devono restare leggibili e le azioni dipendenti devono
spiegare perché sono sospese.

## Capabilities and Constraints

- Applicazione React/Vite autenticata, servita come SPA sotto `/app/`.
- Accesso limitato ai server Discord in cui il bot è installato e l'utente è
  membro; accesso alle campagne autorizzato dal server.
- Percorsi per panoramica, compagnia, archivio sessioni, lettura della cronaca,
  trascrizione, scene, chat col Bardo, entità del mondo e impostazioni.
- Configurazione guidata del server e della campagna; il bot non registra finché
  chiavi e archiviazione necessarie non sono pronte.
- Operazioni amministrative protette dal permesso Discord «Gestisci server»;
  nascondere un collegamento non sostituisce il controllo di autorizzazione.
- Stato e revisione dei lavori IA visibili nell'interfaccia. Ripetere un lavoro
  che può generare un nuovo addebito richiede una conferma esplicita e mostra il
  costo noto quando disponibile.
- Provider cloud configurati con le chiavi del tavolo oppure elaborazione locale
  tramite il computer collegato; nessun abbonamento, credito proprietario o
  priorità acquistabile.
- Percorsi privacy accessibili anche prima del completamento del setup; lettura
  dei dati esistenti preservata durante cambi protetti o stati degradati.
- Interfaccia localizzata almeno in italiano e inglese, con tema chiaro, scuro o
  di sistema.

## Brand Commitments

Il nome è **Lestapenna** e il ruolo narrativo del prodotto è **The Digital
Bard / il Bardo**. La voce è umana, diretta e concreta: usa il lessico del tavolo
e dell'avventura senza nascondere costi, errori o limiti dietro formule
tecniche.

Lestapenna è gratuito e open source sotto AGPL-3.0. Non vende dati, non usa
tracking e non offre abbonamenti. Le chiavi cloud e lo storage appartengono al
tavolo; l'elaborazione locale deve restare un'alternativa reale. Le donazioni
sono facoltative e non sbloccano funzioni o priorità.

## Evidence on Hand

- Descrizione pubblica del prodotto e dei suoi impegni in `../README.md`.
- Architettura delle pagine e dei confini di autorizzazione in `src/App.tsx`.
- Copy reale, stati operativi e terminologia in `src/i18n/it.ts` e
  `src/i18n/en.ts`.
- Contratto API tipizzato in `openapi.json` e `src/api/schema.d.ts`.
- Icone applicative in `public/favicon.svg` e `public/icons.svg`.
- Test di route e componenti sotto `src/**/*.test.tsx`.

Non sono disponibili testimonianze, clienti, benchmark di prodotto o promesse
commerciali da presentare come prova; il frontend non deve inventarli.

## Product Principles

1. **La memoria nasce da ciò che è stato davvero giocato.** Cronaca, audio,
   trascrizione ed entità devono restare riconducibili alla stessa campagna.
2. **Prima si spiega, poi si spende o si modifica.** Costi, conseguenze,
   autorizzazioni e stati degradati devono essere visibili prima dell'azione.
3. **Ogni cosa vive nel proprio confine.** Server, campagna, utente e provider
   hanno scope distinti che navigazione, copy e permessi devono rendere chiari.
4. **I dati restano del tavolo.** Nessun tracking o monetizzazione dei dati;
   cloud con chiavi proprie e percorso locale come alternativa durevole.
5. **Un problema non cancella la storia.** Gli stati di errore proteggono ciò
   che esiste, mantengono la lettura quando possibile e indicano una via di
   recupero concreta.

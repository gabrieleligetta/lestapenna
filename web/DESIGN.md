---
name: "Lestapenna Web"
description: "Un tavolo editoriale e arcano dove la memoria della campagna viene distribuita, letta e interrogata come un mazzo rituale."
colors:
  spell-violet: "#7658d8"
  spell-wash: "#eee9ff"
  seal-gold: "#8a641d"
  gilded-highlight: "#ead8a7"
  deep-aether: "#167487"
  misted-parchment: "#f7f2e8"
  ivory-card: "#fffdf8"
  recessed-parchment: "#f0eadf"
  plum-ink: "#2e2334"
  muted-plum: "#6d6471"
  parchment-edge: "#ded4c4"
  strong-parchment-edge: "#cbbda8"
  ivory-paper: "#fffaf0"
  danger: "#b3261e"
  success: "#0ca30c"
  warning: "#fab219"
  discord-blue: "#5865f2"
  discord-ink: "#ffffff"
  accent-ink: "#ffffff"
  shadow-ink: "#000000"
typography:
  display:
    fontFamily: "Newsreader Variable, Newsreader, Iowan Old Style, Palatino Linotype, Georgia, serif"
    fontSize: "clamp(1.9rem, 4vw, 3.25rem)"
    fontWeight: 600
    lineHeight: 1.12
    letterSpacing: "-0.025em"
  headline:
    fontFamily: "Newsreader Variable, Newsreader, Iowan Old Style, Palatino Linotype, Georgia, serif"
    fontSize: "clamp(1.35rem, 2.3vw, 1.8rem)"
    fontWeight: 600
    lineHeight: 1.12
  title:
    fontFamily: "Manrope Variable, Manrope, Inter, system-ui, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 700
    lineHeight: 1.3
  body:
    fontFamily: "Manrope Variable, Manrope, Inter, system-ui, sans-serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.55
  control:
    fontFamily: "Manrope Variable, Manrope, Inter, system-ui, sans-serif"
    fontSize: "1rem"
    fontWeight: 700
    lineHeight: 1.3
  compact-label:
    fontFamily: "Manrope Variable, Manrope, Inter, system-ui, sans-serif"
    fontSize: "0.85rem"
    fontWeight: 600
    lineHeight: 1.3
  label:
    fontFamily: "Manrope Variable, Manrope, Inter, system-ui, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 700
    lineHeight: 1.3
    letterSpacing: "0.12em"
rounded:
  radius-1: "0.375rem"
  radius-2: "0.5rem"
  radius-3: "0.75rem"
  radius-4: "1rem"
  radius-5: "1.5rem"
  radius-pill: "999px"
spacing:
  space-1: "0.25rem"
  space-2: "0.5rem"
  space-3: "0.75rem"
  space-4: "1rem"
  space-5: "1.5rem"
  space-6: "2rem"
  space-7: "3rem"
  space-8: "4rem"
components:
  button-primary:
    backgroundColor: "{colors.spell-violet}"
    textColor: "{colors.accent-ink}"
    typography: "{typography.control}"
    rounded: "{rounded.radius-3}"
    padding: "0.7rem 1rem"
    height: "2.8rem"
  button-secondary:
    backgroundColor: "{colors.ivory-card}"
    textColor: "{colors.plum-ink}"
    typography: "{typography.control}"
    rounded: "{rounded.radius-2}"
    padding: "0.5rem 0.75rem"
    height: "2.5rem"
  button-discord:
    backgroundColor: "{colors.discord-blue}"
    textColor: "{colors.discord-ink}"
    typography: "{typography.control}"
    rounded: "{rounded.radius-3}"
    padding: "0.75rem 1.35rem"
    height: "2.8rem"
  input:
    backgroundColor: "{colors.misted-parchment}"
    textColor: "{colors.plum-ink}"
    typography: "{typography.body}"
    rounded: "{rounded.radius-2}"
    padding: "0.5rem 0.75rem"
    height: "2.5rem"
  chip:
    backgroundColor: "{colors.ivory-card}"
    textColor: "{colors.muted-plum}"
    typography: "{typography.compact-label}"
    rounded: "{rounded.radius-pill}"
    padding: "0.3rem 0.75rem"
    height: "2.3rem"
  chip-active:
    backgroundColor: "{colors.gilded-highlight}"
    textColor: "{colors.plum-ink}"
    typography: "{typography.compact-label}"
    rounded: "{rounded.radius-pill}"
    padding: "0.3rem 0.75rem"
    height: "2.3rem"
  card:
    backgroundColor: "{colors.ivory-card}"
    textColor: "{colors.plum-ink}"
    rounded: "{rounded.radius-4}"
    padding: "1rem"
  nav-item:
    backgroundColor: "{colors.spell-wash}"
    textColor: "{colors.plum-ink}"
    typography: "{typography.body}"
    rounded: "{rounded.radius-3}"
    padding: "0.55rem 0.65rem"
  modal:
    backgroundColor: "{colors.ivory-card}"
    textColor: "{colors.plum-ink}"
    rounded: "{rounded.radius-4}"
    padding: "1rem"
  tarot-card:
    backgroundColor: "#352146"
    textColor: "#f8ecd0"
    typography: "{typography.display}"
    rounded: "{rounded.radius-3}"
    padding: "0.75rem 0.75rem 1rem"
  ai-job-card:
    backgroundColor: "{colors.ivory-card}"
    textColor: "{colors.plum-ink}"
    typography: "{typography.body}"
    rounded: "{rounded.radius-3}"
    padding: "0.5rem 0.75rem"
---

# Design System: Lestapenna Web

## Overview

**Creative North Star: "Il Tavolo del Cartomante"**

L'interfaccia tratta la memoria della campagna come un mazzo disposto sul
tavolo: ogni server, campagna, sessione ed entità è qualcosa da riconoscere,
aprire e mettere in relazione. Il mondo è arcano editoriale — colto, caldo e
preciso — e usa il rituale delle carte per dare identità alla navigazione senza
trasformare ogni controllo in un oggetto di scena.

La base operativa resta leggibile e disciplinata: superfici avorio, gerarchie
tipografiche nette e spazi regolari sostengono compiti lunghi e configurazioni
delicate. Viola, oro, bagliori, sigilli e carte entrano nei punti di scelta,
passaggio o memoria. I componenti devono quindi sentirsi rituali e luminosi, ma
mai genericamente fantasy, teatrali o simili a una dashboard SaaS intercambiabile.

**Key Characteristics:**

- Carta calda e inchiostro prugna come campo di lavoro quotidiano.
- Newsreader per la voce narrativa; Manrope per orientamento e operazioni.
- Viola come energia attiva, oro come sigillo e selezione, turchese come accento
  informativo secondario.
- Carte, medaglioni, bordi incisi e gesti di distribuzione come firma, non come
  rivestimento universale.
- Profondità a strati rituali con bagliori concentrati sui punti focali.
- Parità intenzionale fra tema chiaro e tema scuro.

## Colors

La palette combina pergamena, avorio e inchiostro con tre accenti controllati:
viola magico, oro antico e turchese profondo.

### Primary

- **Viola Incantesimo** (`#7658d8`): azioni primarie, focus, selezioni attive,
  energia del Bardo e indicatori di lavoro IA.
- **Velo d'Incantesimo** (`#eee9ff`): tinta di selezione e fondo leggero per
  stati attivi senza saturare la superficie.

### Secondary

- **Oro di Sigillo** (`#8a641d`): kicker, bordi rituali, glifi, dettagli delle
  carte e scelte che appartengono all'identità della campagna.
- **Luce Dorata** (`#ead8a7`): fondo degli stati selezionati e delle badge
  accentate, sempre con inchiostro scuro.

### Tertiary

- **Etere Profondo** (`#167487`): accento informativo e contrappunto freddo al
  viola, mai sostituto dell'azione primaria.

### Neutral

- **Pergamena Nebbiosa** (`#f7f2e8`): campo generale dell'applicazione e fondo
  incassato dei controlli.
- **Carta d'Avorio** (`#fffdf8`): carte, pannelli, controlli sollevati e superfici
  di lettura.
- **Pergamena Incassata** (`#f0eadf`): secondo livello tonale e separazione
  morbida fra aree.
- **Inchiostro di Prugna** (`#2e2334`): testo principale e icone.
- **Prugna Smorzata** (`#6d6471`): testo secondario, metadati e navigazione non
  attiva.
- **Bordo di Pergamena** (`#ded4c4`) e **Bordo di Pergamena Forte** (`#cbbda8`):
  struttura dei controlli e separazioni.
- **Carta del Diario** (`#fffaf0`): superficie dedicata alle sessioni e alla
  lettura narrativa, con inchiostro proprio.
- **Inchiostro su accento** (`#ffffff` nel tema chiaro, prugna profonda nel
  tavolo notturno) e **Inchiostro d'ombra** (`#000000`): primitivi riservati
  rispettivamente al contrasto sopra colori saturi e alla costruzione di
  overlay e profondità tramite `color-mix`. Il pulsante Discord conserva il
  proprio inchiostro bianco di brand in entrambi i temi.

Il tema scuro non inverte meccanicamente la pagina: la trasforma in un tavolo
notturno. Il campo diventa prugna-nero (`#120d18`), le superfici passano a
`#1c1425`, `#261c31` e `#2c2137`, l'inchiostro a `#f4f0e8`, il viola a
`#9c7cff`, l'oro a `#d8ba72` e l'etere a `#75d7e7`. La carta del diario resta
chiara per conservare la propria natura materiale.

**The Three Inks Rule.** Viola significa energia e azione, oro significa
rituale e identità, etere significa informazione: non scambiarne i ruoli per
varietà decorativa.

**The Night Table Rule.** Ogni nuovo colore del tema chiaro deve avere un
equivalente esplicito nel blocco scuro; nessun token può affidarsi a un'inversione
implicita.

## Typography

**Display Font:** Newsreader Variable, con fallback editoriali Iowan Old Style,
Palatino Linotype e Georgia.

**Body Font:** Manrope Variable, con fallback Manrope, Inter e system UI.

**Character:** Newsreader dà alla memoria il tono di una cronaca letta ad alta
voce; Manrope mantiene impostazioni, dati e controlli contemporanei e precisi.
La coppia evita sia il medievalismo illustrativo sia la neutralità aziendale.

### Hierarchy

- **Display** (600, `clamp(1.9rem, 4vw, 3.25rem)`, 1.12): titoli pagina e
  aperture narrative, con tracking leggermente chiuso (`-0.025em`).
- **Headline** (600, `clamp(1.35rem, 2.3vw, 1.8rem)`, 1.12): sezioni principali
  e titoli di pannello.
- **Title** (700, `1.25rem`, 1.3): titoli operativi, carte e raggruppamenti.
- **Body** (400, `1rem`, 1.55): lettura, descrizioni e form; il testo introduttivo
  resta normalmente entro 64–66 caratteri.
- **Label** (700, `0.75rem`, `0.12em`, maiuscolo quando è un kicker): categorie,
  metadati compatti, intestazioni di navigazione e numerali delle carte.

**The Two Voices Rule.** Newsreader parla per mondo, memoria e gerarchia;
Manrope parla per azioni, dati e orientamento. Non usare la serif come semplice
ornamento dentro controlli ordinari.

## Layout

Il sistema è mobile-first e usa una scala spaziale a base 4 px da `0.25rem` a
`4rem`. Il contenuto principale è centrato, largo al massimo `78rem`, con
padding laterale di `1rem`, apertura di `1.5rem` e chiusura di `4rem`. Form e
sezioni operative restringono la misura a `34rem` o `44rem` per mantenere
leggibili etichette e conseguenze.

A 640 px le tabelle sostituiscono le carte narrative usate su telefono; a
1024 px la sidebar smette di essere un drawer e diventa una colonna persistente;
a 1280 px il diario può aprirsi in una vera doppia pagina. Header e barra di
supporto sono superfici sticky traslucide, mentre scaffali di carte e tab restano
strisce orizzontali scorrevoli quando il contenuto non può comprimersi.

Il documento non scorre mai lateralmente. Uno scorrimento orizzontale è ammesso
solo dentro un componente che lo comunica tramite contenuto tagliato, snap o
controlli. Le scrollbar possono essere nascoste sui percorsi brevi; la
trascrizione lunga mantiene l'eccezione necessaria per mostrare posizione e
accesso rapido.

**The Table Before Columns Rule.** Su schermi stretti, dati narrativi diventano
carte impilate; non costringere descrizioni e nomi a scorrere dentro una tabella.

## Elevation & Depth

La profondità segue la filosofia degli **Strati rituali**. Superfici e carte
ordinarie si sollevano con ombre calde e leggere; modali, drawer e hover usano un
secondo livello strutturale; bagliori viola e ombre arcane appartengono soltanto
a hero, sigilli, carte rituali, azioni primarie e stati attivi. Nel tema scuro le
ombre diventano più dense, non più luminose.

### Shadow Vocabulary

- **Carta appoggiata** (`0 1px 2px rgb(49 35 24 / 0.06), 0 5px 16px rgb(49 35 24 / 0.05)`):
  carte, campi sollevati e pulsanti ordinari.
- **Pannello sollevato** (`0 18px 45px rgb(49 35 24 / 0.12), 0 3px 12px rgb(49 35 24 / 0.08)`):
  drawer, tooltip, hover rilevanti e sovrapposizioni.
- **Presenza arcana** (`0 0 0 1px rgb(138 100 29 / 0.18), 0 20px 60px rgb(118 88 216 / 0.18)`):
  elementi focali che uniscono bordo dorato e aura viola.

**The Earned Glow Rule.** Un bagliore deve segnalare una presenza, una scelta o
un passaggio di stato. Se ogni carta brilla, nessuna carta è importante.

## Shapes

La forma ordinaria è una curva controllata: `0.5rem` per campi e pulsanti,
`0.75rem` per controlli prominenti e `1rem` per carte e pannelli. Le superfici
focali possono arrivare a `1.5rem`. Pillole complete appartengono a badge, chip,
filtri e piccoli controlli di paginazione; cerchi perfetti appartengono a sigilli,
medaglioni e pulsanti iconici.

Le carte rituali usano silhouette più costruite: cornici doppie, tacche sottili,
medaglioni quadrati o circolari mantenuti in proporzione, fondo inciso e bordi
dorati. Tab e controlli testuali restano invece piatti e squadrati quando la
linea di base o la sottolineatura è il vero indicatore.

**The Silhouette Has Meaning Rule.** Pillola, cerchio e carta non sono raggi
intercambiabili: comunicano rispettivamente filtro, simbolo e oggetto narrativo.

## Components

### Buttons

- **Shape:** curva da controllo (`0.5rem`) o prominente (`0.75rem`), peso 700 e
  altezza minima fra `2.5rem` e `2.8rem`.
- **Primary:** Viola Incantesimo con testo bianco; la variante arcana usa un
  gradiente diagonale e un'aura viola contenuta.
- **Hover / Focus:** sollevamento massimo di 2 px e ombra più ampia; il focus è
  sempre un contorno viola da 2 px con offset di 2 px.
- **Secondary:** Carta d'Avorio su bordo di pergamena, senza bagliore a riposo.
- **Discord:** blu Discord dedicato; non riutilizzarlo per azioni interne.
- **Ghost / Link:** nessuna scatola, Viola Incantesimo e sottolineatura; usarlo
  soltanto quando l'azione ha il peso di un collegamento.

### Chips

- **Style:** pillola compatta con superficie avorio, bordo sottile e testo
  smorzato.
- **State:** la selezione passa a Luce Dorata con testo scuro; badge di stato
  aggiungono sempre bordo o testo, perché il colore non è mai l'unico segnale.

### Cards / Containers

- **Corner Style:** pannello curvo (`1rem`), con versioni compatte da `0.75rem`.
- **Background:** Carta d'Avorio sopra Pergamena Nebbiosa; le letture di sessione
  usano Carta del Diario.
- **Shadow Strategy:** Carta appoggiata a riposo; Pannello sollevato soltanto per
  gerarchia o interazione.
- **Border:** bordo di pergamena da 1 px, spesso tinto di viola o oro nei pannelli
  focali.
- **Internal Padding:** da `0.75rem` a `1.5rem`, seguendo la scala condivisa.

### Inputs / Fields

- **Style:** campo incassato sul fondo generale, bordo da 1 px, curva da
  `0.5rem`, testo Manrope.
- **Focus:** bordo Viola Incantesimo più alone esterno da 3 px.
- **Error / Disabled:** rosso semantico con copy esplicito; il disabilitato
  riduce l'opacità a 0.55 e perde il cursore attivo.

Per campi annidati in griglie, fieldset o modali, usare `.form-field` sul label
che avvolge il controllo oppure sul contenitore di label e controllo associati.
La classe impila etichetta, controllo e aiuto e mantiene il controllo largo
quanto la colonna; la superficie può adattare la spaziatura con i token comuni.
Checkbox e radio usano `.settings-form__check` per affiancare il controllo al
testo; `.ai-tier` raggruppa le scelte con una legenda. L'accento nativo usa
`--spell` e conserva semantica e focus del browser. La label può usare una scala
compatta; il testo di input, select e textarea resta `--fs-2` (1rem), peso 400.
I form di segnalazione riusano questa ricetta, senza ridefinire bordo e padding.

Le griglie annidate si adattano alla larghezza del contenitore: per il tuning
locale usare `auto-fit` con minimi limitati al 100%, evitando soglie basate solo
sulla viewport. Nomi bucket e token look lunghi vanno a capo; `.row-actions`
raggruppa le azioni e permette il wrapping.

`.settings-page__head` raggruppa titolo, contesto e ritorno con `--space-3`,
senza sommare margini e gap della pagina. Le checklist complete possono stare
in `details.settings-details`; quelle incomplete restano visibili.

### Navigation

L'header sticky usa un fondo traslucido e sfocato. La sidebar è un drawer sotto
1024 px e una colonna persistente sopra: link smorzati a riposo, lieve movimento
orizzontale in hover, fondo viola chiaro e regolo viola interno per la voce
attiva. Breadcrumb e tab restano più piatti; il tab corrente è segnato da una
linea Viola Incantesimo, non da una nuova carta.

### Dialogs

Le modali sono pannelli da `1rem` con overlay nero al 45%, larghezza massima
contestuale e altezza vincolata alla viewport. Il telaio resta fermo e il corpo
interno scorre, così titolo, chiusura e conseguenze non spariscono durante una
procedura lunga. Escape chiude il dialogo e restituisce il focus al controllo
che lo aveva aperto, dopo la rimozione di `inert` dallo shell. Le ricette dei
gruppi di pulsanti hanno specificità bassa: `.danger-button` e `.primary`
conservano il significato anche in modali e barre amministrative.

I ritorni `.back-link` sono sottolineati e usano `--spell`. Logo, menu account,
scelte mazzo e barra delle scene condividono il target minimo di 2.75rem.
Il selettore del diario mostra il prompt di salto finché nessuna sezione è
iniziata; il frontespizio non viene presentato come la prima sezione.

Le miniature del breadcrumb e del dorso dei tarocchi mantengono il raggio
ottico di 0.2rem: sono riproduzioni in scala, non campi o pannelli operativi.

### Carte rituali

Le carte sono la firma de **Il Tavolo del Cartomante**. Usano fondo viola profondo
(`#352146` verso `#1b1128`), inchiostro avorio (`#f8ecd0`) e bordo dorato
(`#cba45d`), con incisioni sottili, doppia cornice, medaglione e Newsreader. Le
carte vengono distribuite e girate lateralmente, mai capovolte verticalmente;
hover, focus e selezione restano leggibili anche senza animazione.

### Registro dei lavori IA

Il dock dei lavori è fissato sopra la barra di supporto. Ogni lavoro è una carta
compatta dal bordo ordinario; l'icona assume il colore dello stato — viola mentre
lavora, verde quando è pronto, rosso quando fallisce — accanto a un'etichetta
testuale ridondante. Solo lo stato in corso può ruotare.

## Do's and Don'ts

### Do:

- **Do** usare Newsreader per dare voce a mondo e memoria, e Manrope per mantenere
  operazioni e configurazioni precise.
- **Do** mantenere viola, oro ed etere nei rispettivi ruoli semantici.
- **Do** riservare carte rituali, sigilli e bagliori ai momenti di scelta,
  ingresso e memoria.
- **Do** verificare ogni nuovo token sia nel tema chiaro sia nel tavolo notturno.
- **Do** far collassare tabelle narrative in carte sotto 640 px e la sidebar in
  drawer sotto 1024 px.
- **Do** rispettare `prefers-reduced-motion` senza rimuovere gli indicatori di
  stato o selezione.

### Don't:

- **Don't** introdurre fantasy generico: pergamene finte, stemmi casuali, rune o
  ornamenti senza legame con un oggetto o un gesto reale dell'interfaccia.
- **Don't** ricadere in una dashboard SaaS neutra fatta di card blu, griglie
  intercambiabili e tipografia sans uniforme.
- **Don't** trasformare ogni contenitore in una carta dei tarocchi o ogni hover
  in un bagliore.
- **Don't** usare il blu Discord per azioni interne o l'oro come semplice colore
  decorativo.
- **Don't** affidare stato, allineamento o reputazione al solo colore: mantenere
  sempre etichetta, forma, lunghezza o bordo ridondante.
- **Don't** comprimere testo narrativo in tabelle orizzontali su telefono.

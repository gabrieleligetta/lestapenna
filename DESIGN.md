---
name: "Lestapenna — public site"
description: "The table at night: everything dark except what was written down."
colors:
  paper: "#120d18"
  panel: "#1c1425"
  panel-high: "#261c31"
  panel-raised: "#2c2137"
  ink: "#f4f0e8"
  ink-muted: "#b8adbd"
  ink-faint: "#8d8295"
  line: "#3d3048"
  line-strong: "#584568"
  gold: "#d8ba72"
  spell: "#9c7cff"
  spell-wash: "#32264a"
  aether: "#75d7e7"
  green: "#79e879"
  parchment: "#f4ecdc"
  parchment-ink: "#302737"
  parchment-muted: "#4a4050"
  parchment-label: "#513795"
  parchment-rule: "rgba(96, 78, 52, 0.22)"
  on-accent: "#1b1128"
  discord: "#5865f2"
  discord-hover: "#4752c4"
typography:
  display:
    fontFamily: "Newsreader, 'Iowan Old Style', 'Palatino Linotype', Palatino, Georgia, serif"
    fontSize: "clamp(2.5rem, 5.2vw, 4.4rem)"
    fontWeight: 500
    lineHeight: 1.03
    letterSpacing: "-0.035em"
  headline:
    fontFamily: "Newsreader, 'Iowan Old Style', 'Palatino Linotype', Palatino, Georgia, serif"
    fontSize: "clamp(1.95rem, 3.9vw, 3rem)"
    fontWeight: 500
    lineHeight: 1.1
    letterSpacing: "-0.025em"
  title:
    fontFamily: "Newsreader, 'Iowan Old Style', 'Palatino Linotype', Palatino, Georgia, serif"
    fontSize: "1.4rem"
    fontWeight: 500
    lineHeight: 1.1
  lede:
    fontFamily: "Manrope, ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif"
    fontSize: "clamp(1.03rem, 1.5vw, 1.17rem)"
    fontWeight: 400
    lineHeight: 1.65
  body:
    fontFamily: "Manrope, ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.65
  label:
    fontFamily: "Manrope, ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif"
    fontSize: "0.74rem"
    fontWeight: 700
    lineHeight: 1.3
    letterSpacing: "0.1em"
  quote:
    fontFamily: "Newsreader, 'Iowan Old Style', 'Palatino Linotype', Palatino, Georgia, serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.75
rounded:
  xs: "0.35rem"
  sm: "0.7rem"
  md: "1rem"
  lg: "1.5rem"
  pill: "999px"
spacing:
  container: "74rem"
  section: "clamp(4.5rem, 8vw, 7.5rem)"
  gutter: "1.25rem"
  pad-card: "1.6rem"
  pad-frame: "1rem"
components:
  button-primary:
    backgroundColor: "{colors.gold}"
    textColor: "{colors.on-accent}"
    typography: "{typography.body}"
    rounded: "{rounded.sm}"
    padding: "0.78rem 1.3rem"
    height: "3.1rem"
  button-secondary:
    backgroundColor: "rgba(255, 255, 255, 0.03)"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    rounded: "{rounded.sm}"
    padding: "0.78rem 1.3rem"
    height: "3.1rem"
  button-discord:
    backgroundColor: "{colors.discord}"
    textColor: "#ffffff"
    typography: "{typography.body}"
    rounded: "{rounded.sm}"
    padding: "0.78rem 1.3rem"
    height: "3.1rem"
  nav-cta:
    backgroundColor: "{colors.gold}"
    textColor: "{colors.on-accent}"
    typography: "{typography.body}"
    rounded: "{rounded.pill}"
    padding: "0.58rem 1.1rem"
    height: "44px"
  cmd:
    backgroundColor: "rgba(156, 124, 255, 0.1)"
    textColor: "{colors.spell}"
    rounded: "{rounded.xs}"
    padding: "0.1rem 0.45rem"
  chip:
    backgroundColor: "rgba(156, 124, 255, 0.08)"
    textColor: "{colors.ink}"
    rounded: "{rounded.pill}"
    padding: "0.3rem 0.6rem"
  tag-default:
    backgroundColor: "rgba(216, 186, 114, 0.1)"
    textColor: "{colors.gold}"
    rounded: "{rounded.pill}"
    padding: "0.25rem 0.6rem"
  panel:
    backgroundColor: "{colors.panel-high}"
    textColor: "{colors.ink-muted}"
    rounded: "{rounded.lg}"
    padding: "clamp(1.5rem, 4vw, 2.4rem)"
  reader-page:
    backgroundColor: "{colors.parchment}"
    textColor: "{colors.parchment-ink}"
    typography: "{typography.quote}"
    rounded: "{rounded.sm}"
    padding: "1.7rem 1.6rem 1.8rem"
---

# Design System: Lestapenna — public site

> This file documents the **public marketing site** in `public/`: six static
> landings, five legal pages and a 404, served by NestJS from disk. The
> authenticated web app has its own system in [`web/DESIGN.md`](web/DESIGN.md).
> **They are not independent.** The colours below are the app's own dark theme,
> copied from `web/src/index.css` `:root[data-theme='dark']`. When that file
> changes, this one is downstream.

## Overview

**Creative North Star: "The table at night"**

The session is over. The lights are low, the dice are still where they fell, and
what remains on the table is the parchment and the pen. Everything on this site
is dark except the thing that was written down — which is the product's whole
claim, drawn rather than argued.

That metaphor decides the palette's grammar. **Gold is not an accent here; it is
a light source.** It appears where reading happens or where the visitor is meant
to act, and nowhere as decoration. Violet is the second rule: it marks what the
AI touched — commands, the speaker labels in a transcript, the chips counting
what a session changed. Parchment is the third and rarest: the only light
surface on the page, reserved for a page of the chronicle itself. A visitor who
scrolls the whole site sees a cream rectangle exactly twice, and both times it
is text the product produced.

The density is editorial rather than promotional. Rules and indexes do the work
that a marketing page would give to cards, because the product is an archive and
the page should read like one. The one animated moment is the hero assembling
itself: transcript lines settle, a seam draws, the chronicle resolves out of
blur. That is the product performing its own pipeline once, on load, and it is
the only animation on the site.

**Key Characteristics:**
- Dark plum ground with a single warm light, never two competing accents
- Newsreader for anything read, Manrope for anything operated
- Indexes, rules and hairlines instead of card grids
- Real content in the mockups; no greeked placeholder bars
- One authored motion moment, and silence everywhere else

## Colors

A night palette with one warm light in it, inherited wholesale from the
application so the marketing page and the product it sells are the same object.

### Primary
- **Candlelight Gold** (`{colors.gold}`): the site's only light source. Primary
  buttons, the header pill, link-next arrows, stage numerals, the seam label in
  the hero, and the `Needed either way` tag. If gold appears somewhere the
  visitor is neither reading nor acting, it is misplaced.

### Secondary
- **Spell Violet** (`{colors.spell}`): marks what the AI touched. Command pills
  (`/listen`, `/forgetme`), speaker names in the transcript, the entity chips, the
  active item in the reader rail. Never used for a call to action.
- **Spell Wash** (`{colors.spell-wash}`): the dark violet ground behind
  violet-marked UI.

### Tertiary
- **Aether Teal** (`{colors.aether}`): carried from the app's palette for parity;
  currently unused on the public site. Available if a third signal is ever
  genuinely needed. Do not reach for it decoratively.
- **Ward Green** (`{colors.green}`): recording state only. It appears in the
  consent card and nowhere else, because a green indicator on this product means
  "a microphone is open".

### Neutral
- **Table Dark** (`{colors.paper}`): the page ground, under two very low-opacity
  violet radial washes and a 1px ruled grid at 2.2% opacity.
- **Panel** (`{colors.panel}`) / **Panel High** (`{colors.panel-high}`) /
  **Panel Raised** (`{colors.panel-raised}`): the three lifted surfaces, in
  increasing nearness to the reader.
- **Ink** (`{colors.ink}`), **Ink Muted** (`{colors.ink-muted}`), **Ink Faint**
  (`{colors.ink-faint}`): headings and strong text, body copy, and secondary
  notes respectively. All three are plum-tinted; none is grey.
- **Line** (`{colors.line}`) / **Line Strong** (`{colors.line-strong}`): plum
  hairlines. This is the border colour, and it is a cool plum, not a warm gold
  tint — the single change that stopped the site reading as a different product
  from the app.
- **Parchment** (`{colors.parchment}`) with **Parchment Ink**
  (`{colors.parchment-ink}`): the written page.

### Named Rules

**The One Light Rule.** Gold is a light source, not a colour. It belongs where
the visitor reads or acts. Two warm accents on one screen means one of them is
decoration, and decoration is what this page is against.

**The Parchment Rule.** The cream surface is the chronicle. It never becomes a
generic light card, a callout, or a quote block. If something is set on
parchment, the product wrote it.

**The Green Means Live Rule.** Green is reserved for recording state. A green
dot next to a finished session tells a visitor the microphone is open, which on
this product is the one lie that matters.

**The Downstream Rule.** These values are copied from
`web/src/index.css :root[data-theme='dark']`. Do not tune them here. Change the
app, then re-copy.

## Typography

**Display Font:** Newsreader Variable (fallback: Iowan Old Style, Palatino, Georgia)
**Body Font:** Manrope Variable (fallback: ui-sans-serif, system-ui)

Both are **self-hosted** from `public/assets/fonts/`, latin and latin-ext
subsets only, with `unicode-range` splits — the six published languages need
nothing more. They are the same two faces the web app loads via
`@fontsource-variable`.

**Character:** A transitional serif with real optical warmth against a geometric
sans with tall x-height and no ornament. The serif carries anything the product
wrote or the visitor reads; the sans carries anything the visitor operates. The
pairing is the product's own division of labour made visible.

### Hierarchy
- **Display** (500, `clamp(2.5rem, 5.2vw, 4.4rem)`, 1.03, -0.035em): the `h1`,
  once per page, max 16ch.
- **Headline** (500, `clamp(1.95rem, 3.9vw, 3rem)`, 1.1): section `h2`.
- **Title** (500, 1.4rem): pipeline stage headings, card headings, index entries.
- **Lede** (400, `clamp(1.03rem, 1.5vw, 1.17rem)`): the paragraph under a
  display or headline. Max 65ch.
- **Body** (400, 1rem, 1.65): everything else. Measure capped 58–78ch depending
  on the container.
- **Label** (700, 0.74rem, 0.1em, uppercase): the `stage-where` column, tags,
  the forge's header row. **Never below 11px.**
- **Quote** (400 italic, 1rem, 1.75): chronicle prose, on parchment or in the
  hero's written pane.

### Named Rules

**The No Kicker Rule.** There is no eyebrow above a heading anywhere on this
site. The uppercase labels that exist (`IN DISCORD`, `THE DEFAULT`) sit beside
or inside a component and name a fact, never above a heading as a warm-up. A
heading that needs a label above it is a heading that is not doing its job.

**The Self-Hosted Rule.** The site claims no third parties are involved. That
claim has to survive someone opening the network tab, so fonts ship from this
origin and never from a font CDN.

## Layout

A single `74rem` container with a `1.25rem` gutter, centred, and every block
sitting on the same left spine. Sections are `clamp(4.5rem, 8vw, 7.5rem)` tall
vertically, with `.section-tight` removing the top pad where two sections read
as one movement.

The recurring structures are: a **split** (`0.88fr` copy beside a `1fr`
artifact) for the sections with an object to show; a **section-heading**
(`0.95fr` heading beside a `1fr` lede, bottom-aligned); and full-width
**indexes** for enumerations.

Breakpoints are `68rem` (three columns become two), `60rem` (splits stack, the
section nav disappears, the header keeps only the action and the language menu)
and `44rem` (everything single-column, the brand wordmark hides so the header
pill fits in six languages).

**Density is asymmetric on purpose.** Two options that are not peers do not get
equal width: the default AI-key card is `1.45fr` against the experimental
machine card's `1fr`, and they are `align-items: start` so neither is padded out
to match the other.

### Named Rules

**The Spine Rule.** Every block starts at the container's left edge. Nothing is
centred into its own narrower well, and nothing stops short of it. The FAQ once
did both and read as a 160px indent against every other section.

**The One Inset Rule.** Card-like surfaces once used four different horizontal
paddings (20, 24, 25.6 and 38.4px), so text began at a slightly different place
in every panel. There are two insets now and no third.

## Elevation & Depth

Layered, not flat, but the layers are tonal first and shadowed second. Depth
comes from the three panel tones plus a plum hairline; shadow is what lifts an
element that is genuinely floating above the page.

**Every shadow leads with offset, not blur.** A 1px border under a wide soft
halo is a glow with a hairline on it, which is the default look this system
rejects.

### Shadow Vocabulary
- **Low** (`0 6px 14px -4px rgba(0,0,0,0.45)`): header pill, small lifted chips.
- **Standard** (`0 16px 32px -14px rgba(0,0,0,0.7)`): panels, the ask card, the
  reader, the invite card.
- **High** (`0 26px 48px -18px rgba(0,0,0,0.78)`): the hero forge only.

## Shapes

Soft rectangles on a four-step radius: `0.35rem` (`xs`) for inline marks such as
command pills and cite chips, `0.7rem` (`sm`) for buttons and small panels,
`1rem` (`md`) for cards and menus, `1.5rem` (`lg`) for hero-weight objects. Pills
(`999px`) are reserved for tags and the header action. The page once carried
eight near-duplicate radii; there are four now and no fifth.

Borders are 1px, always, in plum. There is no coloured left border on cards or
callouts, no hard offset shadow, and no gradient text. The one non-rectangular
shape on the site is the `or` divider between the two branch cards: a 2.6rem
circle on the page ground, carrying a single italic word.

## Components

**Character: sober at rest, alive on touch.** Surfaces are flat and quiet until
the visitor addresses them. Motion is a response to a state, never an ambient
loop.

### Buttons
- **Shape:** gently rounded (`0.75rem`), 3.1rem tall, 44px minimum on touch.
- **Primary:** candlelight gold on plum ink (`{colors.on-accent}`), with a gold
  shadow at negative spread.
- **Secondary:** 1px plum border on a 3%-white wash; border warms to gold on hover.
- **Hover:** `translateY(-2px)` on a 180ms exponential ease-out. `:active`
  returns to 0 — the press has to land.
- **Discord:** brand blue, used only where a Discord account is the subject.

### Command pills (`.cmd`)
The site's signature inline mark: a real slash command set in the sans, violet
on a violet wash, in a 0.35rem rounded box, `white-space: nowrap`. Used inline
in prose. Inside the green recording pill it takes green instead, because it
belongs to that state.

### Cards and panels
- **Corner:** `{rounded.md}` for content cards, `{rounded.lg}` for hero-weight panels.
- **Background:** a 160° gradient between two panel tones, never a flat fill.
- **Border:** 1px `{colors.line}`; `{colors.line-strong}` when the panel is lifted.
- **Padding:** `1.7rem var(--pad-card) 1.8rem`. Every dark surface that holds
  text uses the same horizontal inset (`--pad-card`, 1.6rem); a surface that
  frames *another* surface — the reader, the ask card — uses `--pad-frame` (1rem).

### Index (`.index-grid`)
Enumerations are set as a bordered index — icon, term, one line of definition —
rather than as a grid of equal cards. Cells carry uniform padding and draw their
own bottom and right hairlines. This is the house alternative to a feature grid.

### Navigation
Sticky, translucent (`rgba(18,13,24,0.72)` with a 14px backdrop blur), with a
hairline that fades in only once the header is actually overlaying content. The
section links vanish under 60rem and are not replaced by a hamburger: the single
gold pill is the only thing worth exposing at that width.

### The forge (signature)
The hero artifact: attributed transcript lines, a seam labelled with a quill,
then the chronicle written from those exact lines, then chips counting what the
session changed. It is the product performing its own transformation, and it is
the only place on the site where animation runs — a staggered settle, then a
`clip-path` and blur resolve, once, on load.

### The reader (signature)
A parchment page in a dark chrome, carrying **real chronicle prose**, beside a
rail naming the app's actual sections. It replaced a fake browser window full of
grey placeholder bars.

### Named Rules

**The One Moment Rule.** The site gets one authored animation: the forge, on
load. Scroll-reveal on every block reads as a page loading slowly rather than as
anything designed, and ambient infinite loops are noise. Anything else animates
only in response to hover, focus or an open state.

**The Drawn Icon Rule.** Icons come from `public/assets/icons.svg` — a 24px box,
1.6 stroke, round caps, no fills. Never a unicode glyph in the text stream: a
lozenge, a tick or an arrow typed as text renders in whatever the OS substitutes.

## Do's and Don'ts

### Do:
- **Do** copy colour changes down from `web/src/index.css :root[data-theme='dark']`
  rather than tuning them here.
- **Do** put gold only where the visitor reads or acts, and violet only on what
  the AI touched.
- **Do** add new icons to `icons.svg` at 24×24 with a 1.6 stroke, and reference
  them with `<use href="/assets/icons.svg#i-name">`.
- **Do** keep every landing's markup identical across the six languages. They are
  generated from the English file; hand-syncing six files is how they drift.
- **Do** keep functional text at 11px or above, and interactive targets at 44px
  unless the control is an inline link inside a sentence.
- **Do** put real content in mockups. If a component needs filler to look right,
  the component is wrong.

### Don't:
- **Don't** put an eyebrow or kicker above a heading.
- **Don't** number a list unless the order is the information. The pipeline and
  the setup steps qualify; features never do.
- **Don't** use green for anything but recording state.
- **Don't** set body text on parchment unless the product wrote it.
- **Don't** add a scroll-reveal, an ambient pulse, or a second animated moment.
- **Don't** load a font, a script or a stylesheet from a third-party origin.
- **Don't** centre a block into its own narrow well; everything sits on the spine.
- **Don't** give two non-equivalent options equal visual weight.

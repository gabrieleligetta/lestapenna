import { SessionRagIndex } from './sessionRag';
import { COVERAGE_REGISTERS } from './outputSchemas';

type CoverageRegister = typeof COVERAGE_REGISTERS[number];

export interface AnalystCoverageFaction {
    id?: string | null;
    name: string;
    isParty?: boolean;
}

export interface AnalystCoverageContext {
    transcript: string;
    factions?: AnalystCoverageFaction[];
}

type LootClass = {
    label: string;
    aliases: string[];
    acquisition: RegExp;
};

/** A combat event can prove presence when the same individual is also a fought monster. */
export function combatNpcEventName(event: any): string | null {
    if (String(event?.type ?? '').toUpperCase() !== 'COMBAT') return null;
    const name = String(event?.name ?? '').trim();
    return name || null;
}

const LOOT_CLASSES: LootClass[] = [
    {
        label: 'currency/payment',
        aliases: ['monete', 'moneta', 'oro', 'gold', 'coins', 'coin'],
        acquisition: /\b(?:ricev\w*|received|otten\w*|given|pagament\w*|payment|ricompens\w*|reward\w*|anticip\w*|finanziament\w*)\b/,
    },
    {
        label: 'potion',
        aliases: ['pozione', 'pozioni', 'potion', 'potions'],
        acquisition: /\b(?:acquist\w*|comprat\w*|bought|purchased|ricev\w*|received|trovat\w*|found|crea(?:to|ta|ti|te|re|ndo)|crafted|forgiat\w*|forged|fabbricat\w*|fatt\w*)\b/,
    },
    {
        label: 'map/navigation chart',
        aliases: ['mappa', 'mappe', 'map', 'maps', 'carte di navigazione', 'navigation chart'],
        acquisition: /\b(?:ricev\w*|received|trovat\w*|found|donat\w*|given|consegn\w*|delivered|fornit\w*|fornisc\w*|supplied|rilasci\w*|issued|arriv\w*)\b/,
    },
    {
        label: 'travel pass/permit',
        aliases: ['lasciapassare', 'lascia passare', 'laissez passe', 'travel pass', 'permit'],
        acquisition: /\b(?:ricev\w*|received|donat\w*|given|consegn\w*|delivered|fornit\w*|fornisc\w*|supplied|rilasci\w*|issued|presentat\w*)\b/,
    },
    {
        label: 'wine',
        aliases: ['vino', 'vini', 'wine'],
        acquisition: /\b(?:acquist\w*|comprat\w*|bought|purchased|ricev\w*|received|trovat\w*|found|donat\w*|given|gifted|regalat\w*)\b/,
    },
];

function normalized(value: unknown): string {
    return String(value ?? '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

function padded(value: unknown): string {
    const text = normalized(value);
    return text ? ` ${text} ` : '';
}

function hasAlias(text: string, aliases: string[]): boolean {
    const haystack = padded(text);
    return aliases.some(alias => haystack.includes(` ${normalized(alias)} `));
}

function compactEvidence(value: string): string {
    const oneLine = value.replace(/\s+/g, ' ').trim();
    return oneLine.length > 180 ? `${oneLine.slice(0, 177)}...` : oneLine;
}

function isHistoricalRecapTurn(turn: string): boolean {
    const opening = normalized(turn).slice(0, 500);
    if (/\b(?:sessione scorsa|scorsa sessione|ultima sessione|l altra volta|recap|riassunt\w*)\b/.test(opening)) {
        return true;
    }
    // A player returning after an absence is commonly brought up to speed with "we did it
    // yesterday, I'll tell you". Everything in that speaker turn is evidence about the previous
    // session even though its verbs are perfectly explicit acquisitions. Requiring both a past
    // anchor and a retelling cue avoids treating an ordinary in-session "yesterday" as a recap.
    const pastAnchor = /\bieri\b/.test(opening);
    const retelling = /\b(?:ti racconto|racconta\w*|cosa (?:e|era) success\w*|l abbiamo fatto|avevamo fatto)\b/.test(opening);
    return pastAnchor && retelling;
}

function transcriptUnits(transcript: string): string[] {
    const turns = new SessionRagIndex(transcript).turnsIn().map(turn => turn.content).filter(Boolean);
    const source = turns.length > 0 ? turns : [transcript];
    // One stored recording may be several minutes long and therefore become one RAG "turn".
    // Matching an item near the end against an unrelated verb near the beginning both creates a
    // false signal and cites the wrong passage. Acquisition is a local event: keep the verb and
    // item in the same sentence/clause, then show that exact clause to the repair turn.
    return source
        .filter(turn => !isHistoricalRecapTurn(turn))
        .flatMap(turn => turn
            .split(/\n+|(?<=[.!?;])\s+/)
            .map(clause => clause.trim())
            .filter(Boolean));
}

function acquisitionEvidence(transcript: string, lootClass: LootClass): string | null {
    const units = transcriptUnits(transcript);
    for (const unit of units) {
        const text = normalized(unit);
        const verb = lootClass.acquisition.exec(text);
        if (!verb) continue;
        const aliasPositions = lootClass.aliases
            .map(alias => text.indexOf(normalized(alias)))
            .filter(index => index >= 0);
        // Even inside one ASR sentence, do not bind facts hundreds of characters apart. This is
        // deliberately stricter than the prompt: the guard may miss an uncertain acquisition,
        // but it must never force the model to invent one merely to pass validation.
        if (aliasPositions.some(index => Math.abs(index - verb.index) <= 180)) {
            return compactEvidence(unit);
        }
    }
    return null;
}

function words(value: unknown): string[] {
    return normalized(value).split(/\s+/).filter(word => word.length > 2 && ![
        'the', 'and', 'for', 'from', 'with', 'della', 'delle', 'degli', 'alla', 'alle', 'del', 'dei',
        'una', 'uno', 'locanda', 'citta', 'city'
    ].includes(word));
}

function sameName(left: unknown, right: unknown): boolean {
    const a = normalized(left);
    const b = normalized(right);
    if (!a || !b) return false;
    if (a === b || a.includes(b) || b.includes(a)) return true;
    const aWords = new Set(words(a));
    const bWords = new Set(words(b));
    if (aWords.size === 0 || bWords.size === 0) return false;
    let overlap = 0;
    for (const word of aWords) if (bWords.has(word)) overlap++;
    return overlap / Math.min(aWords.size, bWords.size) >= 0.6;
}

function locationCovered(candidate: any, locations: any[]): boolean {
    return locations.some(location =>
        sameName(candidate?.micro, location?.micro)
        && (!candidate?.macro || !location?.macro || sameName(candidate.macro, location.macro))
    );
}

function factionMentioned(name: string, structuredEvidence: string): boolean {
    const canonical = normalized(name);
    if (!canonical) return false;
    if (padded(structuredEvidence).includes(` ${canonical} `)) {
        return true;
    }
    // The model may canonicalise only the distinctive part ("Impero di Al-Ajanib" vs DB
    // "Regno di Al-Ajanib"). Accept that alias only in already-structured event evidence, never
    // across the raw transcript: a lone place name such as Caelum must not manufacture a faction.
    const generic = new Set(['regno', 'kingdom', 'impero', 'empire', 'culto', 'cult', 'gilda', 'guild', 'ordine', 'order', 'organizzazione', 'organization']);
    const distinctive = words(canonical).filter(word => !generic.has(word));
    return distinctive.length > 0 && distinctive.every(word => padded(structuredEvidence).includes(` ${word} `));
}

function factionCovered(candidate: AnalystCoverageFaction, updates: any[]): boolean {
    const id = normalized(candidate.id);
    return updates.some(update =>
        (id && normalized(update?.id) === id)
        || sameName(candidate.name, update?.name)
    );
}

const COPY_SIGNAL = /\b(?:seconda|secondo|second|another|altra|ulteriore)\s+(?:copia|copy|replica)\b|\b(?:copia|copy|replica)\b.{0,60}\b(?:donat|given|creat|forgiat|crafted|made|consegn|delivered)\b/;

function artifactHasCompanion(artifact: any, artifacts: any[]): boolean {
    const sourceWords = new Set(words(artifact?.name));
    return artifacts.some(other => {
        if (other === artifact) return false;
        if (sameName(artifact?.name, other?.name)) return true;
        // Copies often receive editorially distinct names ("Anello dell'Effimero Presente" vs
        // "Anello Illusorio donato a Yvonne"). Sharing the physical-item noun is enough here:
        // the copy signal came from the source description, so this is not a generic dedupe test.
        return words(other?.name).some(word => sourceWords.has(word));
    });
}

/**
 * Cross-field recall guard for the Analyst's four weakest registers.
 *
 * It does not extract new facts and never mutates the answer. It points out contradictions already
 * visible in the transcript/output so code mode can spend one of its existing retry turns fixing
 * them: a visited place missing from location_updates, a canonical faction named elsewhere but
 * absent from faction_updates, a confirmed acquisition class absent from loot/artifacts, or a
 * physical artifact copy collapsed into its source record.
 */
export function validateAnalystCoverage(output: any, context: AnalystCoverageContext): string[] {
    if (!output || typeof output !== 'object' || Array.isArray(output)) return [];

    const issues: string[] = [];
    const loot = Array.isArray(output.loot) ? output.loot : [];
    const artifacts = Array.isArray(output.artifacts) ? output.artifacts : [];
    const registerText = JSON.stringify([...loot, ...artifacts]);

    const presentNpcs = Array.isArray(output.present_npcs) ? output.present_npcs : [];
    const monsters = Array.isArray(output.monsters) ? output.monsters : [];
    const npcEvents: any[] = Array.isArray(output.npc_events) ? output.npc_events : [];
    const missingPhysicalNpcs = npcEvents
        .map(combatNpcEventName)
        .filter((name: string | null): name is string => Boolean(name))
        .filter((name: string) => monsters.some((monster: any) => sameName(monster?.name, name)))
        .filter((name: string, index: number, all: string[]) => all.findIndex((other: string) => sameName(other, name)) === index)
        .filter((name: string) => !presentNpcs.some((present: unknown) => sameName(present, name)));
    if (missingPhysicalNpcs.length > 0) {
        issues.push(`present_npcs omit named combatants also recorded in monsters: ${missingPhysicalNpcs.join(', ')}`);
    }

    const dossierUpdates = Array.isArray(output.npc_dossier_updates) ? output.npc_dossier_updates : [];
    const missingFirstAppearanceDossiers = npcEvents
        .filter((event: any) => String(event?.type ?? '').toUpperCase() === 'FIRST_APPEARANCE')
        .map((event: any) => String(event?.name ?? '').trim())
        .filter(Boolean)
        .filter((name: string, index: number, all: string[]) => all.findIndex(other => sameName(other, name)) === index)
        .filter((name: string) => !dossierUpdates.some((update: any) => sameName(update?.name, name)));
    if (missingFirstAppearanceDossiers.length > 0) {
        issues.push(`npc_dossier_updates omit new NPCs with FIRST_APPEARANCE: ${missingFirstAppearanceDossiers.join(', ')}`);
    }

    for (const lootClass of LOOT_CLASSES) {
        const evidence = acquisitionEvidence(context.transcript, lootClass);
        if (evidence && !hasAlias(registerText, lootClass.aliases)) {
            issues.push(`loot/artifacts omit a confirmed ${lootClass.label} acquisition (evidence: "${evidence}")`);
        }
    }

    const locationUpdates = Array.isArray(output.location_updates) ? output.location_updates : [];
    const travelSequence = Array.isArray(output.travel_sequence) ? output.travel_sequence : [];
    const missingLocations = travelSequence
        .filter((candidate: any, index: number, all: any[]) =>
            candidate?.micro
            && all.findIndex(other => sameName(other?.macro, candidate?.macro) && sameName(other?.micro, candidate?.micro)) === index
            && !locationCovered(candidate, locationUpdates)
        )
        .map((candidate: any) => [candidate?.macro, candidate?.micro].filter(Boolean).join(' - '));
    if (missingLocations.length > 0) {
        issues.push(`location_updates do not cover visited travel_sequence places: ${missingLocations.join('; ')}`);
    }

    const factionUpdates = Array.isArray(output.faction_updates) ? output.faction_updates : [];
    // Do not use faction_updates themselves as mention evidence: that would make the check
    // tautological. The transcript and the other Analyst fields are the independent sources.
    const factionEvidence = JSON.stringify({
        world_events: output.world_events || [],
        npc_events: output.npc_events || [],
        faction_affiliations: output.faction_affiliations || [],
    });
    const missingFactions = (context.factions || [])
        .filter(faction => !faction.isParty)
        .filter(faction => factionMentioned(faction.name, factionEvidence))
        .filter(faction => !factionCovered(faction, factionUpdates))
        .map(faction => faction.name);
    if (missingFactions.length > 0) {
        issues.push(`faction_updates omit canonical factions named in this session: ${missingFactions.join(', ')}`);
    }

    for (const artifact of artifacts) {
        const detail = normalized(`${artifact?.description || ''} ${artifact?.effects || ''}`);
        if (COPY_SIGNAL.test(detail) && !artifactHasCompanion(artifact, artifacts)) {
            issues.push(`artifact "${artifact?.name || '(unnamed)'}" describes a distinct physical copy but no separate artifact record represents that copy/owner`);
        }
    }

    return issues;
}

export interface CoverageVerdict {
    point: number;
    verdict: 'added' | 'already_covered' | 'not_in_game';
    evidence: string;
    additions?: Partial<Record<CoverageRegister, any[]>>;
}

/**
 * The coverage check as a question, sent once, after the extraction is done.
 *
 * `validateAnalystCoverage` is a heuristic — a keyword next to a verb — and it is right often
 * enough to be worth asking, not often enough to be obeyed. On session 22 it read the master's
 * out-of-character «the map's resolution is awful, but this is what I found» as a map acquired;
 * the loop answered «fix only the points listed», and the model invented «Mappa dell'area», which
 * reached production. Asked as a question instead, the replay kept the loot empty — but it answered
 * by rewriting the whole extraction, twice, at output price, and once left out a real gap.
 *
 * So the points go out numbered, with the extraction beside them, and come back as verdicts.
 */
export function coverageVerificationPrompt(issues: string[], extraction: unknown): string {
    return `## COVERAGE CHECK
Your extraction (below) was compared with the transcript by a keyword check. Each numbered point is
a POSSIBLE gap, and the check is often wrong: it cannot tell a game event from table talk. Look at
the transcript and give one verdict per point:
- "added": it is an in-game fact of THIS session and the extraction misses it. Put the missing
  entries in "additions", in the same shape as the extraction, and quote the transcript line in
  "evidence".
- "already_covered": the extraction already has it, perhaps under another name. Quote that entry.
- "not_in_game": out-of-character talk, a recap of an earlier session, or something the party
  already owned. Quote the line that shows it.
Only the additions are applied; the rest of your extraction is kept as it is. An absence the
transcript supports is a correct answer. Never add an entry you cannot quote.

POINTS:
${issues.map((issue, index) => `${index + 1}. ${issue}`).join('\n')}

YOUR EXTRACTION:
${JSON.stringify(extraction)}`;
}

/**
 * What the verdicts change, decided here and not by the model.
 *
 * Only an "added" verdict with a quote and at least one entry adds anything, and only to the
 * registers the check can flag. Everything else — a decline, an addition without a quote, a key
 * outside those registers — leaves the extraction as it was: the guarantee is here, not in the
 * prompt, the same way `normalizeAppearanceOutput` drops a trait without evidence.
 */
export function applyCoverageVerdicts(extraction: any, verdicts: unknown): {
    output: any; added: number; declined: number; discarded: number;
} {
    const output = { ...extraction };
    let added = 0;
    let declined = 0;
    let discarded = 0;
    for (const verdict of Array.isArray(verdicts) ? verdicts as CoverageVerdict[] : []) {
        if (verdict?.verdict !== 'added') { declined++; continue; }
        const entries = COVERAGE_REGISTERS
            .map(key => [key, Array.isArray(verdict.additions?.[key]) ? verdict.additions![key]! : []] as const)
            .filter(([, list]) => list.length > 0);
        if (!String(verdict.evidence ?? '').trim() || entries.length === 0) { discarded++; continue; }
        for (const [key, list] of entries) output[key] = [...(Array.isArray(output[key]) ? output[key] : []), ...list];
        added++;
    }
    return { output, added, declined, discarded };
}

import {
    getCampaignSnapshot,
    getQuestHistory,
    findQuestByTitle,
    getOpenQuests,
    getNpcHistory,
    findNpcByName,
    listNpcs,
    listAtlasEntries,
    getAtlasHistory,
    getInventoryHistory,
    findInventoryItemByName,
    getBestiaryHistory,
    findMonsterByName,
    getArtifactHistory,
    findArtifactByName,
    getFactionHistory,
    getCharacterHistory,
    getCampaignCharacters,
    factionRepository,
    recordingRepository,
    artifactRepository,
    questRepository,
    inventoryRepository,
    bestiaryRepository,
    characterRepository,
    getLatestSessionId,
    getFragmentsBySessionId,
    getExplicitSessionNumber,
    entityProfileRepository,
    renderPersonality
} from '../../db';
import type { EntityMediaType } from '../../db/types';
import { searchKnowledge } from '../rag';
import { parseShortId } from '../../utils/shortId';
import { nameOf, type FamilyName } from '../../db/entityFamilies';
import { resolveEntity } from '../../services/entityResolver';
import { expandTranscriptLines, type TranscriptLine } from '../../utils/transcript';
import { AgentTool } from './runtime';
import { SessionRagIndex, matchesAllTerms, significantTerms } from './sessionRag';

function asLimit(value: any, fallback: number, max: number): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
    return Math.min(Math.floor(parsed), max);
}

/**
 * The fields that say *who this is*, as opposed to the ones that say what it did.
 *
 * Every entity type spells it differently — `name`, `title`, macro/micro for a place — and no
 * caller here knows which type it is holding, so all of them are tried.
 */
function identityOf(record: any): string {
    return [record?.name, record?.title, record?.macro_location, record?.micro_location]
        .filter(Boolean).join(' ').toLowerCase();
}

/**
 * Matches first, and among them the ones the query actually names.
 *
 * Searching the whole serialised record is right — asking for a name and being shown who mentions
 * it is often what the Analyst wants. Returning them in table order is not: asked for
 * "Mangiatrice Farfalle", the register answered with two NPCs whose *descriptions* mention her,
 * and put the Mangiatrice herself third. At `limit: 3` she is the one that falls off the end, and
 * a model that asked "does she exist?" is told, in effect, no.
 *
 * Stable within each group, so whatever order the repository chose survives underneath.
 */
function rankByIdentity<T>(rows: T[], query: string): T[] {
    if (!query) return rows;
    const named: T[] = [];
    const mentioned: T[] = [];
    for (const row of rows) {
        (matchesAllTerms(identityOf(row), query) ? named : mentioned).push(row);
    }
    return [...named, ...mentioned];
}

/**
 * Drops the empty fields of a record and keeps everything else whole.
 *
 * It used to cut every string at 600 characters, which is the length of an NPC's biography — so
 * the register answered about a character the campaign has known for ten sessions with a sentence
 * and a half and an ellipsis. Nothing is cut here any more: the only bound left is the window
 * itself, applied once in `runtime.ts` where it can be measured against the model's actual size.
 */
/**
 * Bookkeeping the model has no use for, and one of which actively misled it.
 *
 * `rag_sync_needed`, `campaign_id`, the numeric row `id` and the alignment counters say nothing
 * about the world; they only cost context and invite the model to reason about them. `short_id`
 * stays — the extraction refers to entities by it — but it is why a query once read
 * `ptsw4 Indagare su Pestum`, which `shortIdHint` now catches.
 */
const PLUMBING = new Set(['id', 'campaign_id', 'entity_id', 'rag_sync_needed',
    'moral_score', 'ethical_score', 'moral_weight', 'ethical_weight']);

function compactRecord(record: any): any {
    if (!record || typeof record !== 'object') return record;
    const result: Record<string, any> = {};
    for (const [key, value] of Object.entries(record)) {
        if (value === null || value === undefined || value === '') continue;
        if (PLUMBING.has(key)) continue;
        result[key] = value;
    }
    return result;
}

/**
 * Merges the recorded appearance/personality card (`entity_profile`) into a
 * dossier row before it goes back to the model — the same data
 * `search.ts#collectProfileMentions` pre-injects into the system prompt, but a
 * model that calls this tool for an appearance question anyway (rather than
 * reading the pre-injected block) must land on the same grounded data, not the
 * bare dossier row, or it falls back to inventing one (the "Astrid Foe" bug).
 */
function withRecordedAppearance(campaignId: number, mediaType: EntityMediaType, entityKey: string | undefined | null, record: any): any {
    if (!record || !entityKey) return record;
    const profile = entityProfileRepository.getForEntity(campaignId, mediaType, entityKey);
    if (!profile) return record;
    const appearance = (profile.appearance_text || '').trim();
    const personality = renderPersonality(profile);
    if (!appearance && !personality) return record;
    return {
        ...record,
        recorded_appearance: appearance || undefined,
        recorded_personality: personality || undefined,
        recorded_appearance_hand_written: profile.is_manual ? true : undefined,
        // Right next to the field list itself, not just in the system prompt —
        // this is the exact data a model reaches for a tool to get, and the exact
        // data it is tempted to paraphrase back field-by-field instead of narrating.
        recorded_appearance_note: 'These are the real, grounded traits — but never repeat them back as a field list. Narrate them in your persona\'s voice.',
    };
}

function manifestoSections(manifesto: string): Record<string, string> {
    const sections: Record<string, string> = {};
    if (!manifesto) return sections;

    const parts = manifesto.split(/\n(?=#{2,3}\s+)/g);
    for (const part of parts) {
        const title = (part.match(/^#{2,3}\s*(.+)$/m)?.[1] || 'overview')
            .replace(/[^\p{L}\p{N}\s_-]/gu, '')
            .trim()
            .toLowerCase();
        if (title) sections[title] = part;
    }
    if (Object.keys(sections).length === 0) sections.overview = manifesto;
    return sections;
}

/**
 * Every name the register knows, once, so a transcript miss can point somewhere.
 *
 * Built lazily because most runs never need it, and cached because the scene index asks for it
 * once per scene.
 */
/**
 * The one-word names the register never wrote down.
 *
 * At the table nobody says "Corona di Spine": they say "la corona". The register says the full
 * name, `includes` sees two different strings, and the scene where the party debates the crown
 * comes back carrying no known entity at all. An `aliases` column would fix it for NPCs — four of
 * them have one, hand-filled — and nowhere else: artifacts, quests, items and places have no such
 * column, so `Corona di Spine` could not have an alias even in principle.
 *
 * So the aliases are derived instead of stored, from the register itself: a word that occurs in
 * exactly one registered name identifies that entity, and a word that occurs in two identifies
 * nothing and is left alone. Nothing is written to the database — deriving is not deciding, and
 * merging entities stays a human's call.
 */
export function discriminatingWords(named: Array<{ name: string; type: string }>, isRare: (word: string) => boolean): Map<string, string> {
    const owners = new Map<string, Set<string>>();
    for (const entry of named) {
        for (const word of significantTerms(entry.name)) {
            if (!owners.has(word)) owners.set(word, new Set());
            owners.get(word)!.add(entry.name);
        }
    }
    const alias = new Map<string, string>();
    for (const [word, names] of owners) {
        // Unique in the register is not enough. `vecchio` belongs to one entity — the Vecchio dei
        // Tarocchi — and is also an ordinary Italian adjective, so on its own it dragged that NPC
        // into twenty-two scenes out of twenty-three; `del`, four letters short of being filtered,
        // dragged in every place whose name contains it. A name has to be rare where it is spoken.
        if (names.size === 1 && isRare(word)) alias.set(word, Array.from(names)[0]);
    }
    return alias;
}

/**
 * True when `text` names this entity — by its full name, or by a word only it owns.
 *
 * A derived alias has to be said more than once. It is a single common-ish word standing in for a
 * whole name, so one passing occurrence proves nothing: `nome` said once does not make a stretch of
 * session about Il Senza Nome, while `corona` said five times does make it about the crown.
 */
export function namesEntity(text: string, entity: string, alias: Map<string, string>, minHits: number = 1): boolean {
    if (matchesAllTerms(text, entity)) return true;
    return significantTerms(entity).some(word =>
        alias.get(word) === entity && text.split(word).length - 1 >= minHits);
}

/**
 * The NPC a name means, exact first and then the way a person would read it.
 *
 * `findNpcByName` matches the name literally, which is right when writing a row
 * and wrong when a model asks a question: "Retore delle Spore" and "Il Retore
 * delle Spore" are the same character, and the literal lookup answered nothing.
 * A miss costs a whole agent turn — the model has to notice the empty dossier
 * and try `find_entities` instead — so the ladder `resolve_entity` already had
 * lives here, and both tools read through it.
 */
export function findNpc(campaignId: number, name: string): any | undefined {
    const raw = String(name || '').replace(/\(.*?\)/g, '').replace(/\s+/g, ' ').trim();
    if (!raw) return undefined;

    const exact = findNpcByName(campaignId, raw);
    if (exact) return exact;

    const low = raw.toLowerCase();
    return listNpcs(campaignId).find((n: any) =>
        n.name?.toLowerCase().includes(low) || low.includes(n.name?.toLowerCase()) ||
        (n.aliases && `,${n.aliases.toLowerCase()},`.includes(`,${low},`)) ||
        // Last, and only after the containment tests above have had their say, so a
        // literal match still wins: the same name with an article dropped on one
        // side ("Mangiatrice Farfalle" vs "Mangiatrice di Farfalle") is contained
        // in neither direction, and answering "new NPC" there is how a duplicate
        // gets created.
        matchesAllTerms(n.name?.toLowerCase() || '', low));
}

/**
 * The place a name means, when the name is not spelled the way the atlas files it.
 *
 * A location is two columns, `macro - micro`, and only `resolve_entity` knew it.
 * `get_entity_history` split the string itself and passed an empty macro when the
 * model had written just the place — and `lower(macro_location) = lower('')`
 * matches nothing, ever, so a history lookup by the name a person would say came
 * back empty in every campaign. It also split on the first separator, which files
 * "Caelum - Locanda - La Lancia di Tyr" under Locanda: not empty, just the wrong
 * place's events.
 */
export function findLocation(campaignId: number, name: string): any | undefined {
    const low = String(name || '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!low) return undefined;

    const all = listAtlasEntries(campaignId);
    // Longest micro first, so the full "Locanda - La Lancia di Tyr" wins over the
    // "Locanda" it contains.
    return [...all]
        .sort((a: any, b: any) => (b.micro_location || '').length - (a.micro_location || '').length)
        .find((l: any) => {
            const full = `${l.macro_location} - ${l.micro_location}`.toLowerCase();
            return full === low || full.includes(low) || low.includes((l.micro_location || '').toLowerCase());
        });
}

function registerNames(campaignId: number): Array<{ name: string; type: string; shortId?: string }> {
    const named: Array<{ name: string; type: string; shortId?: string }> = [];
    const add = (rows: any[], type: string) => {
        for (const row of rows) {
            // `character_name` among them: a player character has no `name`
            // column, so without it every PC of every campaign was invisible to
            // the register — the one place an agent looks to find out that a
            // name it cannot find in a transcript exists at all.
            const name = row?.name
                || row?.character_name
                || row?.title
                || [row?.macro_location, row?.micro_location].filter(Boolean).join(' - ');
            if (name) named.push({ name: String(name), type, shortId: row?.short_id || undefined });
        }
    };
    add(listNpcs(campaignId), 'npc');
    add(listAtlasEntries(campaignId), 'location');
    add(questRepository.listAllQuests(campaignId), 'quest');
    add(inventoryRepository.listAllInventory(campaignId), 'item');
    add(bestiaryRepository.listAllMonsters(campaignId), 'monster');
    add(factionRepository.listFactions(campaignId, true), 'faction');
    add(artifactRepository.listArtifacts(campaignId), 'artifact');
    // Retired characters included everywhere the model asks «what exists»: a
    // name it cannot place is a name it invents an NPC for.
    add(getCampaignCharacters(campaignId, { includeRetired: true }), 'character');
    return named;
}

/**
 * What to do when the transcript says nothing.
 *
 * `{count: 0, results: []}` is a dead end, and a model reads it as "this does not exist": the 27B
 * writer searched the transcript for `Tabita` four different ways and concluded she is not in the
 * session. She is not — the name is never spoken in 73k characters — but she is in the register,
 * has been for sessions, and one lookup would have said so. An empty answer that knows where the
 * answer is should say where it is.
 */
/**
 * A short id handed to a transcript search, which is always a mistake and a silent one.
 *
 * `ptsw4 Indagare su Pestum` scored on `pestum` alone and came back with three plausible-looking
 * passages about nothing — so it could not be caught by the empty-answer path, which is why this
 * runs *before* the search rather than after it. Nobody at the table says `ptsw4`: it is a database
 * handle, and the query has to be answered by naming the entity it points at.
 */
/**
 * Why the register said nothing, when the reason is that it has never said anything.
 *
 * `{count: 0, results: []}` cannot distinguish "this campaign has no NPCs yet" from "your query
 * was wrong", and those call for opposite reactions. On the first session of a campaign *every*
 * register lookup is empty, and an unexplained empty answer is exactly what made a model spend
 * eight calls and thirty-one thousand tokens looking for something that was somewhere else.
 *
 * So the cold start says so, in the answer itself — the same place `elsewhereHint` puts its
 * redirect, because that is the moment the model is deciding what to do next.
 *
 * It has to say what to *do*. The first wording led with "do not insist", and both a local model
 * and Gemini went on calling `find_entities` seven and three more times, reading the same 271
 * characters each time. The redirect that worked — the one that cut a run from 522s to 64s — never
 * told a model to stop: it named the tool to call instead. So this one states the conclusion the
 * emptiness implies (every entity here is new) and lists exactly which tools are pointless, rather
 * than asking for restraint.
 */
function coldStartNote(campaignId: number): { note: string } | null {
    if (registerNames(campaignId).length > 0) return null;
    return {
        // One record, not an envelope: `toolResultEnvelope` wraps it, and returning a shape that
        // already looks like one produced `{count:1,results:[{count:0,results:[]}]}`.
        note: 'FIRST SESSION: the register is empty and will stay empty for this whole analysis. '
            + 'It follows that EVERY entity in the text is NEW: extract it with its full name and no id. '
            + 'These tools all answer empty and there is no point calling them: find_entities, resolve_entity, '
            + 'get_npc_dossier, get_entity_history, get_open_quests, search_historical_rag.'
    };
}

function shortIdHint(campaignId: number, query: string): { hint: string; found: Array<{ name: string; type: string }> } | null {
    for (const word of query.split(/\s+/)) {
        const shortId = parseShortId(word);
        if (!shortId) continue;
        const entity = registerNames(campaignId).find(entry => entry.shortId === shortId);
        if (!entity) continue;
        return {
            found: [entity],
            hint: `"${shortId}" is a database short_id, not a word spoken at the table: it will never appear in the transcript. `
                + `It points at ${entity.type} "${entity.name}". Use resolve_entity({type:"${entity.type}",name:"${entity.name}"}) `
                + `or get_entity_history, and search the transcript only for words the players actually said.`
        };
    }
    return null;
}

function elsewhereHint(campaignId: number, query: string): { hint: string; found: Array<{ name: string; type: string }> } | null {
    if (!query.trim()) return null;
    const named = registerNames(campaignId);

    const alias = discriminatingWords(named, () => true);
    const found = named.filter(entry => matchesAllTerms(entry.name.toLowerCase(), query)
        || namesEntity(query.toLowerCase(), entry.name, alias));
    if (found.length === 0) return null;
    const first = found[0];
    return {
        found,
        hint: `"${query}" does not appear in the transcript, but the register knows it as ${first.type} "${first.name}". `
            + `Use resolve_entity({type:"${first.type}",name:"${first.name}"}) and then get_entity_history or get_npc_dossier.`
    };
}

/**
 * Every scene of the session with the register entities it names — what `list_scenes` answers.
 *
 * A function of its own because the same answer is also computed up front and put in the cached
 * session prefix (`sessionCache.ts#sessionIndexBlock`): the tool and the prefix must never
 * disagree about what a scene contains.
 */
export function sceneIndex(campaignId: number, sessionRag: SessionRagIndex): any[] {
    const known = registerNames(campaignId);
    const turns = sessionRag.turnsIn();
    const alias = discriminatingWords(known, word => sessionRag.spokenRarely(word));
    return sessionRag.scenes().map(scene => {
        // The whole scene, not its preview: a name said once in the middle of it is
        // exactly the one worth reporting, and the preview is the first 300 characters.
        const body = turns.slice(scene.from, scene.to).map(t => t.content).join(' ').toLowerCase();
        return {
            ...scene,
            known: Array.from(new Set(known.filter(e => namesEntity(body, e.name, alias, 2)).map(e => e.name)))
        };
    });
}

/**
 * Tools both the session agents and the Bard read the same way: same name, same words,
 * same answer. Declared once so the two sets cannot drift apart.
 */
const campaignSnapshotTool = (campaignId: number): AgentTool => ({
    name: 'get_campaign_snapshot',
    description: 'Returns the campaign\'s current snapshot: place, quests, main context.',
    parameters: {},
    async run() {
        return compactRecord(getCampaignSnapshot(campaignId));
    }
});

/** The families a tool can name, by the word the model uses for each. */
const TOOL_FAMILIES: Record<string, FamilyName> = {
    npc: 'npcs', location: 'locations', quest: 'quests', item: 'inventory',
    monster: 'bestiary', artifact: 'artifacts', faction: 'factions', character: 'characters',
};

/** The row a short id copied from the context designates, if any: the id wins over a name. */
function rowByShortId(campaignId: number, type: string, id: unknown): any | null {
    const family = TOOL_FAMILIES[type];
    return family ? resolveEntity(campaignId, family, { id }) : null;
}

const entityHistoryTool = (campaignId: number): AgentTool => ({
    name: 'get_entity_history',
    description: 'Retrieves the DB history for npc, location, quest, item, monster, artifact, faction or character.',
    parameters: {
        type: 'npc | location | quest | item | monster | artifact | faction | character',
        id: 'Short ID from the context, when known: it is exact, a name may be spelled differently',
        name: 'Entity name, when there is no ID',
        limit: 'Maximum events, default 8',
    },
    async run(args) {
        const type = String(args.type || '').toLowerCase();
        const byId = rowByShortId(campaignId, type, args.id);
        const name = byId ? nameOf(TOOL_FAMILIES[type], byId) : String(args.name || '');
        const limit = asLimit(args.limit, 8, 20);
        let rows: any[] = [];

        // Both of these resolve the name before querying: the history tables are
        // keyed on the canonical spelling, and a model writes the spoken one.
        if (type === 'npc') {
            const npc = byId ?? findNpc(campaignId, name);
            rows = npc ? getNpcHistory(npc.id) : [];
        }
        else if (type === 'quest') {
            const quest = byId ?? findQuestByTitle(campaignId, name);
            rows = quest ? getQuestHistory(quest.id) : [];
        }
        else if (type === 'item') {
            const item = byId ?? findInventoryItemByName(campaignId, name);
            rows = item ? getInventoryHistory(item.id) : [];
        }
        else if (type === 'monster') {
            const monster = byId ?? findMonsterByName(campaignId, name);
            rows = monster ? getBestiaryHistory(monster.id) : [];
        }
        // These three have a history table but had no way in. Their RAG card
        // carries a timeline capped by size, so without them «what did this
        // artifact used to be» had exactly one answer, and a truncated one.
        else if (type === 'artifact') {
            const artifact = byId ?? findArtifactByName(campaignId, name);
            rows = artifact ? getArtifactHistory(artifact.id) : [];
        }
        else if (type === 'faction') {
            const faction = byId ?? factionRepository.findFactionByName(campaignId, name);
            rows = faction ? getFactionHistory(faction.id) : [];
        }
        else if (type === 'character') {
            const character = byId ?? characterRepository.findCharacterByName(campaignId, name);
            rows = character ? getCharacterHistory(character.id) : [];
        }
        else if (type === 'location') {
            const place = byId ?? findLocation(campaignId, name);
            rows = place ? getAtlasHistory(place.id) : [];
        }

        const events = rows.slice(-limit).map(compactRecord);
        return events.length > 0 ? events : (coldStartNote(campaignId) ?? events);
    }
});

const openQuestsTool = (campaignId: number): AgentTool => ({
    name: 'get_open_quests',
    description: 'Lists the campaign\'s open quests.',
    parameters: { limit: 'Maximum results, default 12' },
    async run(args) {
        const open = getOpenQuests(campaignId, asLimit(args.limit, 12, 30)).map(compactRecord);
        return open.length > 0 ? open : (coldStartNote(campaignId) ?? open);
    }
});

export function createAgentTools(campaignId: number, sessionRag: SessionRagIndex, manifesto: string = ''): AgentTool[] {
    const manifestoIndex = manifestoSections(manifesto);

    return [
        {
            name: 'get_transcript_overview',
            // This, `list_candidate_names` and `list_scenes` used to be STEP 1-2-3 of every run, and
            // they answer the same for the same transcript — so the agent spent its whole tool budget
            // re-deriving them, turn after uncached turn. They are now computed once into the cached
            // session prefix (`sessionCache.ts#sessionIndexBlock`); the tools stay for a different
            // `limit` or a model that asks anyway. The descriptions and the prompts in
            // `summaryAgents.ts` say the same thing and have to move together.
            description: 'Deterministic view of the current transcript: size, speakers, places, fragment count. '
                + 'Already in the SESSION INDEX at the head of this conversation — do not call it to read that again.',
            parameters: {},
            async run() {
                return sessionRag.overview();
            }
        },
        {
            name: 'list_scenes',
            description: 'Index of the session: every scene with its place, speakers, characteristic words, '
                + 'entities the register already knows, and a preview. Already in the SESSION INDEX at the head of this '
                + 'conversation: read it there, then go down into one scene with get_scene instead of searching blind.',
            parameters: {},
            async run() {
                return sceneIndex(campaignId, sessionRag);
            }
        },
        {
            name: 'get_scene',
            description: 'Returns in full the turns of a scene listed in the SESSION INDEX, when you need to read a whole scene rather than search inside it.',
            parameters: { id: 'Scene id, e.g. "scene-4"' },
            async run(args) {
                return sessionRag.sceneTurns(String(args.id || ''));
            }
        },
        {
            name: 'list_transcript_mentions',
            description: 'Turns of the current transcript that mention a name, place, item, quest or faction. '
                + 'If the subject is a known entity, query the register FIRST (resolve_entity, get_npc_dossier, get_entity_history): '
                + 'the transcript is transcribed speech, and often the name is never spoken in it at all.',
            parameters: { query: 'Name or term to search for', limit: 'Maximum occurrences, default 12' },
            async run(args) {
                const query = String(args.query || '');
                const misdirected = shortIdHint(campaignId, query);
                if (misdirected) return misdirected;
                const hits = sessionRag.mentions(query, asLimit(args.limit, 12, 30));
                return hits.length > 0 ? hits : (elsewhereHint(campaignId, query) ?? hits);
            }
        },
        {
            name: 'list_speaker_turns',
            description: 'The more substantial turns of one speaker/PC in the current transcript, in chronological order. With a query, only the ones on that topic.',
            parameters: { speaker: 'Speaker/PC name', limit: 'Maximum turns, default 10', query: 'Optional topic filter' },
            async run(args) {
                return sessionRag.speakerTurns(String(args.speaker || ''), asLimit(args.limit, 10, 30),
                    undefined, args.query ? String(args.query) : undefined);
            }
        },
        {
            name: 'list_transcript_locations',
            description: 'Returns the places of the current transcript in chronological order, where they are marked.',
            parameters: {},
            async run() {
                return sessionRag.locationsInOrder();
            }
        },
        {
            name: 'list_candidate_names',
            description: 'Recurring proper names in the current transcript, extracted by code with their frequency '
                + '(the first 60 are already in the SESSION INDEX; call it only for a longer list). '
                + 'Each one must either end up in the extraction or be discarded on purpose: this is the list that prevents omissions. '
                + 'It also shows the transcript\'s inconsistent spellings (e.g. the same name heard three ways by Whisper).',
            parameters: { limit: 'Maximum candidates, default 60' },
            async run(args) {
                return sessionRag.candidateNames(asLimit(args.limit, 60, 120));
            }
        },
        {
            name: 'search_manifesto',
            description: 'Searches the cached, sectioned campaign manifesto. Use it for global context instead of keeping the whole manifesto in the prompt.',
            parameters: { query: 'Terms to search for in the manifesto', limit: 'Maximum sections, default 3' },
            async run(args) {
                const query = String(args.query || '').toLowerCase();
                const limit = asLimit(args.limit, 3, 8);
                const rows = Object.entries(manifestoIndex)
                    .map(([section, content]) => {
                        const lc = content.toLowerCase();
                        const score = query
                            ? query.split(/\s+/).filter(Boolean).reduce((sum, token) => sum + (lc.includes(token) ? 1 : 0), 0)
                            : 1;
                        return { section, score, content };
                    })
                    .filter(row => row.score > 0)
                    .sort((a, b) => b.score - a.score)
                    .slice(0, limit);
                return rows;
            }
        },
        {
            name: 'get_manifesto_sections',
            description: 'Lists the available sections of the cached manifesto.',
            parameters: {},
            async run() {
                return Object.keys(manifestoIndex);
            }
        },
        {
            name: 'search_historical_rag',
            description: 'Searches the campaign\'s historical RAG memory, indexed from previous sessions.',
            parameters: { query: 'Question or terms to search for', limit: 'Maximum fragments, default 5' },
            async run(args) {
                const fragments = await searchKnowledge(campaignId, String(args.query || ''), asLimit(args.limit, 5, 8));
                return fragments.map(content => ({ content }));
            }
        },
        {
            name: 'search_session_rag',
            description: 'Searches the current session\'s transcript. One query at a time, not five concepts at once: '
                + 'it is a lexical search over transcribed speech, so asking for one thing in the words that were actually said wins. '
                + 'If you are looking for a known entity, go through the register FIRST.',
            parameters: { query: 'Terms, NPC, place or quest to search for', limit: 'Maximum fragments, default 5' },
            async run(args) {
                // Whole fragments, not their first 900 characters. The score is computed on all
                // 2200 of them, so a head-cut showed the model a passage that need not contain
                // what made it rank: `Corona di Spine` returned a page about prestidigitazione.
                const query = String(args.query || '');
                const misdirected = shortIdHint(campaignId, query);
                if (misdirected) return misdirected;
                const hits = sessionRag.search(query, asLimit(args.limit, 3, 5))
                    .map(fragment => ({ id: fragment.id, score: fragment.score, content: fragment.content }));
                return hits.length > 0 ? hits : (elsewhereHint(campaignId, query) ?? hits);
            }
        },
        {
            name: 'get_transcript_window',
            description: 'Retrieves a compact window of the current transcript around a query.',
            parameters: { query: 'Text anchor', chars: 'Maximum size in characters, default 5000, max 40000' },
            async run(args) {
                return { content: sessionRag.windowAround(String(args.query || ''), asLimit(args.chars, 5000, 40000)) };
            }
        },
        campaignSnapshotTool(campaignId),
        {
            name: 'find_entities',
            description: 'Searches known entities in the DB by type: npc, location, quest, item, monster, faction, artifact, character.',
            parameters: { type: 'Entity type', query: 'Optional text filter', limit: 'Maximum results, default 10' },
            async run(args) {
                const type = String(args.type || '').toLowerCase();
                const query = String(args.query || '').toLowerCase();
                const limit = asLimit(args.limit, 10, 25);
                let rows: any[] = [];

                if (type === 'npc') rows = listNpcs(campaignId);
                else if (type === 'location') rows = listAtlasEntries(campaignId);
                else if (type === 'quest') rows = questRepository.listAllQuests(campaignId);
                else if (type === 'item') rows = inventoryRepository.listAllInventory(campaignId);
                else if (type === 'monster') rows = bestiaryRepository.listAllMonsters(campaignId);
                else if (type === 'faction') rows = factionRepository.listFactions(campaignId, true);
                else if (type === 'artifact') rows = artifactRepository.listArtifacts(campaignId);
                else if (type === 'character') rows = getCampaignCharacters(campaignId, { includeRetired: true });

                const matched = rows.filter(row => !query || matchesAllTerms(JSON.stringify(row).toLowerCase(), query));
                const found = rankByIdentity(matched, query).slice(0, limit).map(compactRecord);
                return found.length > 0 ? found : (coldStartNote(campaignId) ?? found);
            }
        },
        entityHistoryTool(campaignId),
        openQuestsTool(campaignId),
        {
            name: 'get_npc_dossier',
            description: 'Dossier of an NPC by ID, name or alias: who they are, what is known, what they have done. The right way to learn who an NPC is before looking for them in the transcript.',
            parameters: { id: 'Short ID from the context, when known', name: 'NPC name or alias, when there is no ID' },
            async run(args) {
                return compactRecord(rowByShortId(campaignId, 'npc', args.id) ?? findNpc(campaignId, String(args.name || '')));
            }
        },
        {
            name: 'resolve_entity',
            description: 'Checks and normalizes an NPC or place name against the DB. Returns the canonical name/ID if already known, otherwise reports that it is new. Use it to avoid duplicates and dirty names.',
            parameters: { type: 'npc | location', name: 'Name to check' },
            async run(args) {
                const type = String(args.type || '').toLowerCase();
                const raw = String(args.name || '').replace(/\(.*?\)/g, '').replace(/\s+/g, ' ').trim();
                if (!raw) return { match: false, reason: 'empty' };

                if (type === 'npc') {
                    const hit = findNpc(campaignId, raw);
                    return hit
                        ? { match: true, canonical: hit.name, id: hit.short_id, status: hit.status }
                        : { match: false, hint: 'New NPC: use the clean proper name, with no role in parentheses.' };
                }
                if (type === 'location') {
                    const hit = findLocation(campaignId, raw);
                    return hit
                        ? { match: true, location_id: hit.short_id, macro: hit.macro_location, micro: hit.micro_location }
                        : { match: false, hint: 'New place: use the same macro/micro you put in travel_sequence/location_updates.' };
                }
                return { match: false, reason: 'type must be npc or location' };
            }
        }
    ];
}

/**
 * Reduced, read-only tool set for askBard (outside a session, with no sessionRag/manifesto
 * available): only DB/RAG lookups over the campaign's history, NEVER web search or general
 * knowledge. Used as an extra bounded layer on top of the existing RAG pipeline (askBard
 * invokes these tools ONLY when the context already retrieved is not enough), not as a
 * replacement for the current retrieval.
 */
/**
 * The two tools an appearance analysis needs and no other agent had.
 *
 * They are separate from `createBardoTools` because they answer a question the
 * chat never asks — *what does this look like* — and both reach material the
 * rest of the tool set cannot see: what a faction dresses its members in, and
 * what was said out loud at the table.
 */
export function createAppearanceTools(campaignId: number): AgentTool[] {
    return [
        {
            name: 'get_faction_profile',
            description: 'Returns a faction of this campaign with its description, so the livery, uniform or armour its members wear can be read. Use it for every faction the subject belongs to.',
            parameters: { id: 'Short ID from the context, when known', name: 'Faction name, or part of it, when there is no ID' },
            async run(args) {
                const byId = rowByShortId(campaignId, 'faction', args.id);
                const query = String(args.name || '').trim();
                if (!byId && !query) return { found: false, reason: 'empty name' };

                const faction = byId ?? factionRepository.findFactionByName(campaignId, query)
                    ?? factionRepository.searchFactions(campaignId, query)[0] ?? null;
                if (!faction) return { found: false, hint: 'No faction with this name in the campaign records.' };

                return {
                    found: true,
                    name: faction.name,
                    type: faction.type,
                    status: faction.status,
                    // The hand-written one first: what a person wrote about their
                    // own world outranks what was inferred from play.
                    description: faction.manual_description || faction.description || null,
                };
            },
        },
        {
            name: 'search_transcripts',
            description: 'Searches the verbatim recordings of past sessions and returns the passages around each hit, with the session number. This is the only place where the exact words spoken at the table can be read; the RAG holds summaries, not speech. '
                + 'It matches a literal substring of what was SAID, so it takes any words, not only names: a master narrating a scene says «vedete», «il corpo», «l\'altare» and rarely repeats who is present, so the description of a room or a fight is usually found by its own words rather than by a name.',
            parameters: { name: 'A name, or any words that were spoken', limit: 'Maximum passages, default 6' },
            async run(args) {
                const passages = recordingRepository.searchTranscripts(
                    campaignId,
                    String(args.name || ''),
                    asLimit(args.limit, 6, 12),
                );
                return passages.map(passage => ({
                    session: passage.session_number ?? passage.session_id,
                    excerpt: passage.excerpt,
                }));
            },
        },
    ];
}

/**
 * Reading a passage, once searching has found it.
 *
 * `search_transcripts` answers «is it there», one recording row at a time — and a row
 * is one speaker's twenty seconds. Enough to know the moment exists, never enough to
 * read how it went, and no window parameter could change that: a row is the unit that
 * query returns.
 *
 * This one crosses rows. It finds the evening the phrase was said in and reads the
 * lines around it on a single clock, both speakers and both directions, which is what
 * «what happened in this moment» actually requires. Separate from the search because
 * it is only worth its tokens to an agent that already knows which passage it wants.
 */
export function createTranscriptReadingTools(campaignId: number): AgentTool[] {
    return [
        {
            name: 'read_transcript_around',
            description: 'Reads the conversation around a name or phrase as it was spoken: several speakers, in order, before and after the moment. Use it after search_transcripts has shown the moment is there and you need to know how it went. Pass the session number search_transcripts reported, or the passage read may come from a different evening that mentions the same name.',
            parameters: {
                query: 'Name or phrase the passage is about',
                session: 'Session number to read, as reported by search_transcripts. Optional',
                chars: 'How much to read around it, default 3000, maximum 6000',
            },
            async run(args) {
                const chars = asLimit(args.chars, 3000, MAX_TRANSCRIPT_WINDOW_CHARS);
                const query = String(args.query || '');
                // Session numbers start at 1, so 0 covers every way of saying «not given»:
                // absent, null, and the empty string a model sometimes sends for optional.
                const session = Number(args.session) > 0 ? Number(args.session) : null;
                const found = recordingRepository.transcriptSessionAround(campaignId, query, session);
                if (!found) return [];

                // One clock, both directions. `expandTranscriptLines` is the same
                // assembling the summary and the web page use, so what an agent reads
                // here is the evening in the order it was heard — not a row.
                const lines = expandTranscriptLines(found.entries);
                const at = anchorLine(lines, query, found.anchorTimestamp);
                return [{
                    session: found.session_number,
                    excerpt: stretchAround(lines, at, chars, query),
                }];
            },
        },
    ];
}

/** As much of a recording as one tool answer may carry. */
const MAX_TRANSCRIPT_WINDOW_CHARS = 6000;

/**
 * Where in the evening the phrase was said.
 *
 * The text first, the clock as the fallback: a query is usually a name or a quoted
 * phrase, and the line containing it is the moment. When the anchor row held segments
 * that `expandTranscriptLines` split or merged differently, the words may not survive
 * as one string — so the recording's own timestamp still points at the right minute.
 */
function anchorLine(lines: TranscriptLine[], query: string, anchorTimestamp: number): number {
    const needle = query.trim().toLowerCase();
    const spoken = needle ? lines.findIndex(line => line.text.toLowerCase().includes(needle)) : -1;
    if (spoken >= 0) return spoken;

    const nearest = lines.findIndex(line => line.absoluteTime >= anchorTimestamp);
    return nearest >= 0 ? nearest : Math.max(0, lines.length - 1);
}

/**
 * One line, cut to a budget without losing what was searched for.
 *
 * Only ever needed when a single speaking turn is longer than the whole budget, which
 * is rare and is exactly when the head of it is the least useful part.
 */
function centreOn(line: string, query: string, chars: number): string {
    if (line.length <= chars) return line;
    const at = line.toLowerCase().indexOf(query.trim().toLowerCase());
    if (at < 0) return line.slice(0, chars);
    const from = Math.max(0, Math.min(at - Math.floor((chars - query.length) / 2), line.length - chars));
    return line.slice(from, from + chars);
}

/**
 * The lines around one of them, up to a character budget.
 *
 * Outwards from the anchor and alternating, so the answer holds what led up to the
 * moment as well as what followed — a scene read only forwards starts after the thing
 * that caused it. The speaker's name rides on each line: a transcript of who-said-what
 * with the who removed is the same problem this tool exists to fix, one level down.
 */
function stretchAround(lines: TranscriptLine[], at: number, chars: number, query: string): string {
    if (lines.length === 0) return '';
    const render = (line: TranscriptLine): string =>
        `${line.characterName ? `${line.characterName}: ` : ''}${line.text}`;

    // The anchor is cut rather than allowed to overflow: a budget the caller declared
    // bounds what reaches the model's window, and one long turn at the centre is the
    // case that would break it silently. Cut *around the match*, not from the head —
    // the one good idea in the row-bound path this replaces. Taking the first N
    // characters of a long turn is how you return everything except the thing that
    // was asked for.
    const taken = [centreOn(render(lines[at]), query, chars)];
    let budget = chars - taken[0].length;
    let before = at - 1;
    let after = at + 1;

    while (budget > 0 && (before >= 0 || after < lines.length)) {
        if (before >= 0) {
            const line = render(lines[before--]);
            if (line.length + 1 > budget) break;
            taken.unshift(line);
            budget -= line.length + 1;
        }
        if (after < lines.length) {
            const line = render(lines[after++]);
            if (line.length + 1 > budget) break;
            taken.push(line);
            budget -= line.length + 1;
        }
    }
    return taken.join('\n');
}

export function createBardoTools(campaignId: number): AgentTool[] {
    return [
        campaignSnapshotTool(campaignId),
        {
            name: 'find_entities',
            description: 'Searches known entities in the DB by type: npc, location, quest, item, monster, faction, artifact, character.',
            parameters: { type: 'Entity type', query: 'Optional text filter', limit: 'Maximum results, default 10' },
            async run(args) {
                const type = String(args.type || '').toLowerCase();
                const query = String(args.query || '').toLowerCase();
                const limit = asLimit(args.limit, 10, 25);
                let rows: any[] = [];

                if (type === 'npc') rows = listNpcs(campaignId);
                else if (type === 'location') rows = listAtlasEntries(campaignId);
                else if (type === 'quest') rows = questRepository.listAllQuests(campaignId);
                else if (type === 'item') rows = inventoryRepository.listAllInventory(campaignId);
                else if (type === 'monster') rows = bestiaryRepository.listAllMonsters(campaignId);
                else if (type === 'faction') rows = factionRepository.listFactions(campaignId, true);
                else if (type === 'artifact') rows = artifactRepository.listArtifacts(campaignId);
                else if (type === 'character') rows = getCampaignCharacters(campaignId, { includeRetired: true });

                const profileKeyField: Record<string, string> = { npc: 'short_id', location: 'short_id', artifact: 'short_id', monster: 'short_id', character: 'short_id' };
                const keyField = profileKeyField[type];

                const matched = rows.filter(row => !query || matchesAllTerms(JSON.stringify(row).toLowerCase(), query));
                return rankByIdentity(matched, query)
                    .slice(0, limit)
                    .map(row => keyField ? withRecordedAppearance(campaignId, type as EntityMediaType, row[keyField], row) : row)
                    .map(compactRecord);
            }
        },
        entityHistoryTool(campaignId),
        openQuestsTool(campaignId),
        {
            name: 'get_npc_dossier',
            description: 'Dossier of an NPC by ID, name or alias: who they are, what is known, what they have done. The right way to learn who an NPC is before looking for them in the transcript.',
            parameters: { id: 'Short ID from the context, when known', name: 'NPC name or alias, when there is no ID' },
            async run(args) {
                const npc = rowByShortId(campaignId, 'npc', args.id) ?? findNpc(campaignId, String(args.name || ''));
                return compactRecord(withRecordedAppearance(campaignId, 'npc', (npc as any)?.short_id, npc));
            }
        },
        {
            name: 'resolve_entity',
            description: 'Checks and normalizes an NPC or place name against the DB. Returns the canonical name/ID if already known, otherwise reports that it is new.',
            parameters: { type: 'npc | location', name: 'Name to check' },
            async run(args) {
                const type = String(args.type || '').toLowerCase();
                const raw = String(args.name || '').replace(/\(.*?\)/g, '').replace(/\s+/g, ' ').trim();
                if (!raw) return { match: false, reason: 'empty' };

                if (type === 'npc') {
                    const hit = findNpc(campaignId, raw);
                    return hit
                        ? { match: true, canonical: hit.name, id: hit.short_id, status: hit.status }
                        : { match: false, hint: 'NPC not found in the campaign records.' };
                }
                if (type === 'location') {
                    const hit = findLocation(campaignId, raw);
                    return hit
                        ? { match: true, location_id: hit.short_id, macro: hit.macro_location, micro: hit.micro_location }
                        : { match: false, hint: 'Place not found in the campaign records.' };
                }
                return { match: false, reason: 'type must be npc or location' };
            }
        },
        {
            name: 'search_historical_rag',
            description: 'Searches the campaign\'s historical RAG memory, indexed from previous sessions.',
            parameters: { query: 'Question or terms to search for', limit: 'Maximum fragments, default 5' },
            async run(args) {
                const fragments = await searchKnowledge(campaignId, String(args.query || ''), asLimit(args.limit, 5, 8));
                return fragments.map(content => ({ content }));
            }
        },
        {
            name: 'get_last_session_recap',
            description: 'Returns the complete recap, in chronological order, of the most recent recorded session.',
            parameters: {},
            async run() {
                const latestSessionId = getLatestSessionId(campaignId);
                if (!latestSessionId) return { found: false };
                const fragments = getFragmentsBySessionId(latestSessionId);
                if (fragments.length === 0) return { found: false };
                return {
                    found: true,
                    sessionNumber: getExplicitSessionNumber(latestSessionId),
                    content: fragments.map(f => f.content).join('\n')
                };
            }
        }
    ];
}

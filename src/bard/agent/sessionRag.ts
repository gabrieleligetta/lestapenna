export interface SessionRange {
    start: number;
    end: number;
}

export interface SessionRagFragment {
    id: string;
    content: string;
    /** Character offsets into the indexed text, so evidence can be scoped to a macro-chunk. */
    start: number;
    end: number;
    speaker?: string;
    timestamp?: string;
    score?: number;
}

/**
 * A stretch of the session, as an index entry rather than as text.
 *
 * The point is to be read *before* searching: a model that has seen twenty of these knows where
 * the session went, and asks one question instead of eight blind ones.
 */
export interface SessionScene {
    id: string;
    /** Turn indices, inclusive of `from`, exclusive of `to`. */
    from: number;
    to: number;
    place?: string;
    speakers: string[];
    /** The words that separate this stretch from the rest of the session, not the commonest ones. */
    terms: string[];
    /** Enough of the opening for a person, or a model, to recognise the moment. */
    preview: string;
    chars: number;
}

export interface TranscriptTurn {
    index: number;
    speaker: string;
    content: string;
    /** Character offsets of the source line into the indexed text. */
    start: number;
    end: number;
    location?: string;
    minute?: number;
}

function tokenize(text: string): string[] {
    return text
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .split(/[^a-z0-9#]+/)
        .filter(token => token.length >= 3);
}

/**
 * A span belongs to the range that contains its midpoint. Midpoint ownership (rather than
 * plain overlap) keeps disjoint ranges producing disjoint evidence, which is what stops two
 * macro-chunks from re-reporting the same sentences into the accumulated state.
 */
function inRange(span: { start: number; end: number }, range?: SessionRange): boolean {
    if (!range) return true;
    const midpoint = (span.start + span.end) / 2;
    return midpoint >= range.start && midpoint < range.end;
}

/**
 * The words of a query worth matching on.
 *
 * One- and two-letter words go when a longer one survives: `di`, `la`, `of`, `the` are the pieces
 * a model and a transcript disagree about, never the ones that identify anything. Shared with the
 * register lookups in `tools.ts`, which had the identical bug for the identical reason.
 */
export function significantTerms(query: string): string[] {
    const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return [];
    const significant = words.filter(word => word.length > 2);
    return significant.length > 0 ? significant : words;
}

/** True when every significant word of `query` appears in `haystack` (already lowercased). */
export function matchesAllTerms(haystack: string, query: string): boolean {
    const terms = significantTerms(query);
    return terms.length > 0 && terms.every(term => haystack.includes(term));
}

export class SessionRagIndex {
    private readonly fragments: SessionRagFragment[];
    private readonly text: string;
    private readonly turns: TranscriptTurn[];
    private readonly locations: string[];
    private df?: Map<string, number>;

    constructor(text: string, chunkSize: number = 2200, overlap: number = 250) {
        this.fragments = [];
        this.text = text;
        this.turns = [];
        this.locations = [];
        let index = 0;
        let cursor = 0;
        let currentLocation = '';

        const lines = text.split(/\n+/);
        let lineCursor = 0;
        for (const line of lines) {
            // split() drops the separators, so recover each line's absolute offset by scanning forward.
            const lineStart = text.indexOf(line, lineCursor);
            lineCursor = lineStart + line.length;

            const trimmed = line.trim();
            if (!trimmed) continue;

            // Two spellings, because two writers. `[LUOGO: …]` is the one this index was written
            // against; `--- SCENE CHANGE: [macro] - [micro] ---` is the one `utils/transcript.ts`
            // has actually been emitting. They never matched, so every session read as having
            // happened nowhere: no locations, every turn unplaced, no `@place` on any piece of
            // evidence — while the Analyst was being asked for `location_updates`,
            // `travel_sequence` and `npc_locations` from exactly that index.
            const sceneChange = trimmed.match(/^-{2,}\s*SCENE CHANGE:\s*\[([^\]]*)\]\s*-\s*\[([^\]]*)\]\s*-{2,}$/i);
            const locMatch = trimmed.match(/^\[(?:LUOGO|LOCATION):\s*([^\]]+)\]/i);
            if (sceneChange || locMatch) {
                if (sceneChange) {
                    // "Unchanged" is the marker's way of saying "this half did not move", so the
                    // previous value has to survive rather than be overwritten with the word.
                    const [previousMacro = '', previousMicro = ''] = currentLocation.split(' - ');
                    const macro = /^unchanged$/i.test(sceneChange[1].trim()) ? previousMacro : sceneChange[1].trim();
                    const micro = /^unchanged$/i.test(sceneChange[2].trim()) ? previousMicro : sceneChange[2].trim();
                    currentLocation = [macro, micro].filter(Boolean).join(' - ');
                } else {
                    currentLocation = locMatch![1].trim();
                }
                if (currentLocation && !this.locations.includes(currentLocation)) this.locations.push(currentLocation);
                continue;
            }

            // Four spellings, and the third is the one production actually uses — which is exactly
            // the trap the location marker above fell into, on the line before this one.
            // `prepareCleanText` (summary/transcript.ts:125) writes `[Tommy] testo` with **no
            // colon**, and every pattern here demanded one. Nothing matched, so this index parsed
            // zero turns for every session ever run: `get_transcript_overview` and `list_scenes` —
            // the steps the prompts call FIRST and SECOND — answered with nothing, and
            // `list_candidate_names` handed the model an empty list of names to account for.
            //
            // The colonless form goes last so nothing already recognised changes meaning. It also
            // makes `[USER NOTE] …` parse as a speaker called `USER NOTE`, which is the right
            // reading — it is a turn — but is worth knowing rather than discovering.
            const turnMatch = trimmed.match(/^\[t=(\d+)m\]\s*\[([^\]]+)\]:\s*(.*)$/)
                || trimmed.match(/^\[([^\]]+)\]:\s*(.*)$/)
                || trimmed.match(/^([^:\n]{2,40}):\s*(.*)$/)
                || trimmed.match(/^\[([^\]]+)\]\s+(.*)$/);

            if (turnMatch) {
                const hasMinute = turnMatch.length === 4;
                this.turns.push({
                    index: this.turns.length,
                    minute: hasMinute ? Number(turnMatch[1]) : undefined,
                    speaker: (hasMinute ? turnMatch[2] : turnMatch[1]).trim(),
                    content: (hasMinute ? turnMatch[3] : turnMatch[2]).trim(),
                    location: currentLocation || undefined,
                    start: lineStart,
                    end: lineStart + line.length
                });
            }
        }

        while (cursor < text.length) {
            let end = Math.min(cursor + chunkSize, text.length);
            if (end < text.length) {
                const lastBreak = Math.max(text.lastIndexOf('\n', end), text.lastIndexOf('.', end));
                if (lastBreak > cursor + chunkSize * 0.55) end = lastBreak + 1;
            }

            const content = text.substring(cursor, end).trim();
            if (content.length > 40) {
                this.fragments.push({ id: `session-${index++}`, content, start: cursor, end });
            }

            if (end >= text.length) break;
            cursor = Math.max(end - overlap, cursor + 1);
        }
    }

    overview(range?: SessionRange): any {
        const turns = this.turnsIn(range);
        const speakers = new Map<string, number>();
        for (const turn of turns) {
            speakers.set(turn.speaker, (speakers.get(turn.speaker) || 0) + 1);
        }
        const locations = range
            ? Array.from(new Set(turns.map(turn => turn.location).filter((l): l is string => !!l)))
            : [...this.locations];
        return {
            chars: range ? Math.max(0, range.end - range.start) : this.text.length,
            fragments: this.fragmentsIn(range).length,
            turns: turns.length,
            locations,
            speakers: Array.from(speakers.entries())
                .sort((a, b) => b[1] - a[1])
                .map(([speaker, turns]) => ({ speaker, turns }))
        };
    }

    /** Turns whose source line falls inside the range (all turns when no range is given). */
    turnsIn(range?: SessionRange): TranscriptTurn[] {
        return this.turns.filter(turn => inRange(turn, range));
    }

    /** Fragments whose midpoint falls inside the range (all fragments when no range is given). */
    fragmentsIn(range?: SessionRange): SessionRagFragment[] {
        return this.fragments.filter(fragment => inRange(fragment, range));
    }

    /**
     * How rare each word is across the session. Computed once: the fragments never change.
     *
     * Without it every word of a query weighs the same, and the words a model writes into a query
     * are not equally worth matching: `rituale`, `identificazione`, `visione` are in half the
     * session, `corona` is in the six fragments the question was actually about. A fragment
     * carrying three common words beat the one carrying the rare one, every time.
     */
    private documentFrequency(): Map<string, number> {
        if (!this.df) {
            this.df = new Map();
            for (const fragment of this.fragments) {
                for (const token of new Set(tokenize(fragment.content))) {
                    this.df.set(token, (this.df.get(token) || 0) + 1);
                }
            }
        }
        return this.df;
    }

    /**
     * Fragments that answer a query, ranked by how much they are *about* it.
     *
     * The rule was one point per distinct query word present — no frequency, no rarity. Asked for
     * `Corona di Spine rituale identificazione Tyr` this session put a fragment about
     * prestidigitazione on top, while `corona` occurs fifteen times elsewhere: the top hit had
     * three common words, the real one had the rare word twice and lost. So: tf-idf, damped, which
     * is the smallest rule that puts "says `corona` four times" above "says `rituale` once".
     */
    search(query: string, limit: number = 5, range?: SessionRange): SessionRagFragment[] {
        const scope = this.fragmentsIn(range);
        const queryTokens = tokenize(query);
        if (queryTokens.length === 0) return scope.slice(0, limit);

        const df = this.documentFrequency();
        const total = this.fragments.length || 1;

        return scope
            .map(fragment => {
                const counts = new Map<string, number>();
                for (const token of tokenize(fragment.content)) counts.set(token, (counts.get(token) || 0) + 1);
                const lowered = fragment.content.toLowerCase();
                let score = 0;
                for (const token of queryTokens) {
                    // A word only ever seen as part of a longer one still counts, at half a hit:
                    // `tokenize` cuts on punctuation, so declensions and compounds fall through it.
                    const hits = counts.get(token) ?? (lowered.includes(token) ? 0.5 : 0);
                    if (!hits) continue;
                    score += (1 + Math.log(hits)) * Math.log(1 + total / (1 + (df.get(token) || 0)));
                }
                return { ...fragment, score: Math.round(score * 100) / 100 };
            })
            .filter(fragment => (fragment.score || 0) > 0)
            .sort((a, b) => (b.score || 0) - (a.score || 0))
            .slice(0, limit);
    }

    windowAround(query: string, chars: number = 5000): string {
        const [top] = this.search(query, 1);
        if (!top) return this.fragments.slice(0, 2).map(f => f.content).join('\n\n').substring(0, chars);
        return top.content.substring(0, chars);
    }

    /**
     * Turns that mention something, where "something" is written by a model and the transcript by
     * Whisper.
     *
     * The rule was `includes(query)` — one contiguous string — and it fails on the case that
     * matters. Asked for `Corona di Spine`, this session answered `[]`: the phrase never occurs,
     * while `corona` occurs fifteen times and `spine` twice. A tool that says "nothing" about the
     * object the whole session revolves around is worse than one that says nothing at all, because
     * the model believes it.
     *
     * So: match on words, and rank by how many of them a turn carries. Nothing is thrown away that
     * the old rule would have found — an exact phrase still scores highest — but a turn that says
     * only "la corona" now surfaces instead of vanishing.
     */
    mentions(query: string, limit: number = 12, range?: SessionRange): any[] {
        const terms = significantTerms(query);
        if (terms.length === 0) return [];

        return this.turnsIn(range)
            .map(turn => {
                const haystack = `${turn.speaker} ${turn.content}`.toLowerCase();
                return { turn, hits: terms.filter(term => haystack.includes(term)).length };
            })
            .filter(scored => scored.hits > 0)
            .sort((a, b) => b.hits - a.hits || a.turn.index - b.turn.index)
            .map(scored => scored.turn)
            .slice(0, limit)
            .map(turn => ({
                index: turn.index,
                minute: turn.minute,
                speaker: turn.speaker,
                location: turn.location,
                content: turn.content
            }));
    }

    /**
     * What a speaker said that was worth saying.
     *
     * It used to be the first `limit` turns in order, which on a speaker with a hundred and forty
     * of them means `"Sì."` and `"Ah, che successo?"` — the two most trivial lines of the session,
     * handed over as that character's contribution. The longest turns are the ones carrying an
     * intention, a plan or a description, and an optional `query` narrows to a subject when the
     * caller has one. Chronological order is restored afterwards, because a character's turns read
     * as a sequence.
     */
    speakerTurns(speaker: string, limit: number = 10, range?: SessionRange, query?: string): any[] {
        const needle = speaker.toLowerCase();
        return this.turnsIn(range)
            .filter(turn => turn.speaker.toLowerCase().includes(needle))
            .filter(turn => !query || matchesAllTerms(turn.content.toLowerCase(), query))
            .sort((a, b) => b.content.length - a.content.length)
            .slice(0, limit)
            .sort((a, b) => a.index - b.index)
            .map(turn => ({
                index: turn.index,
                minute: turn.minute,
                location: turn.location,
                content: turn.content
            }));
    }

    locationsInOrder(): string[] {
        return [...this.locations];
    }

    /**
     * The session as a table of contents.
     *
     * Cut where the place changes, or every `turnsPerScene` turns when it does not — and it often
     * does not: session 12 is 333 turns in a single location with no timestamps, so the sequence
     * is the only real boundary there is. Each entry is labelled with the words that separate it
     * from the rest of the session rather than the words it says most, because `che`, `poi` and
     * `allora` are said most everywhere and separate nothing.
     *
     * This is deliberately deterministic. An index of who-met-whom-where would be better and
     * cannot be built here: knowing that the unnamed devil the DM voices *is* Tabita is the
     * extraction this index exists to support.
     */
    scenes(turnsPerScene: number = 15): SessionScene[] {
        const turns = this.turns;
        if (turns.length === 0) return [];

        const bounds: Array<[number, number]> = [];
        let start = 0;
        for (let i = 1; i <= turns.length; i++) {
            const placeChanged = i < turns.length && turns[i].location !== turns[start].location;
            if (i === turns.length || placeChanged || i - start >= turnsPerScene) {
                bounds.push([start, i]);
                start = i;
            }
        }

        const bodies = bounds.map(([from, to]) => turns.slice(from, to).map(t => t.content).join(' '));
        const sceneDf = new Map<string, number>();
        for (const body of bodies) {
            for (const token of new Set(tokenize(body))) sceneDf.set(token, (sceneDf.get(token) || 0) + 1);
        }

        return bounds.map(([from, to], index) => {
            const slice = turns.slice(from, to);
            const counts = new Map<string, number>();
            for (const token of tokenize(bodies[index])) counts.set(token, (counts.get(token) || 0) + 1);

            const terms = Array.from(counts.entries())
                // A word said in nearly every scene is grammar, not subject: `che`, `non`, `per`
                // separate nothing, and undamped they win on frequency alone whatever their rarity.
                .filter(([token]) => (sceneDf.get(token) || 0) <= bounds.length * 0.7)
                .map(([token, hits]) => [token, (1 + Math.log(hits)) * Math.log(1 + bounds.length / (1 + (sceneDf.get(token) || 0)))] as const)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 8)
                .map(([token]) => token);

            const body = bodies[index];
            return {
                id: `scene-${index}`,
                from,
                to,
                place: slice[0].location,
                speakers: Array.from(new Set(slice.map(t => t.speaker))),
                terms,
                preview: body.length > 300 ? `${body.slice(0, 300)}…` : body,
                chars: body.length
            };
        });
    }

    /**
     * True when a word belongs to a few moments rather than to the language.
     *
     * `corona` is said in a quarter of this session's scenes and means the crown; `vecchio` is said
     * in nearly all of them and means old. Both are unique in the register, so only this tells them
     * apart — and it has to be measured on the session, because which words are furniture depends
     * on what was talked about.
     */
    spokenRarely(word: string, share: number = 0.34): boolean {
        const scenes = this.scenes();
        if (scenes.length === 0) return true;
        const turns = this.turns;
        const carrying = scenes.filter(scene =>
            turns.slice(scene.from, scene.to).some(turn => turn.content.toLowerCase().includes(word))).length;
        return carrying / scenes.length <= share;
    }

    /** The whole turns of one scene, by the id `scenes()` gave it. */
    sceneTurns(id: string): TranscriptTurn[] {
        const scene = this.scenes().find(s => s.id === id);
        return scene ? this.turns.slice(scene.from, scene.to) : [];
    }

    /**
     * The names a session mentions, out of Whisper's spoken Italian.
     *
     * A capital letter alone does not mean a name, because most of them are the first word of a
     * sentence: this session's list opened with `I'm (52)`, `Grazie (33)`, `Per (25)`, `Quindi
     * (19)` and a hand-written stop list of twelve words could never keep up. What separates the
     * two is *where* the word sits — a name is said mid-sentence, a sentence-opener never is.
     *
     * Measured on session 12: every noise word above occurs mid-sentence **zero** times, and every
     * real name (`Tommy`, `Antoine`, `Vier`, `Trillo`, `Piero`, `Remì`) occurs there all or nearly
     * all of the time. The scan runs on turn bodies rather than the raw text so the `[TOMMY]:`
     * speaker labels — which are sentence-openers by construction — cannot vote.
     */
    candidateNames(limit: number = 60, range?: SessionRange): string[] {
        const NAME = /\b[A-ZÀ-ÖØ-Ý][a-zà-öø-ÿ']{2,}(?:\s+[A-ZÀ-ÖØ-Ý][a-zà-öø-ÿ']{2,}){0,2}\b/g;
        const total = new Map<string, number>();
        const midSentence = new Map<string, number>();

        for (const turn of this.turnsIn(range)) {
            for (const match of turn.content.matchAll(NAME)) {
                const name = match[0].replace(/\s+/g, ' ').trim();
                // Whisper drops English fragments into Italian speech, and `I'm` is a capital plus
                // two characters one of which is an apostrophe: it matches the name shape, it is
                // said mid-sentence, and it topped session 17's list at 52 occurrences.
                if (name.replace(/[^\p{L}]/gu, '').length < 3) continue;
                total.set(name, (total.get(name) || 0) + 1);
                const before = turn.content.slice(0, match.index).trimEnd();
                if (before && !/[.!?…:;]$/.test(before)) midSentence.set(name, (midSentence.get(name) || 0) + 1);
            }
        }

        return Array.from(total.entries())
            // A third is loose on purpose: Whisper's punctuation is its own invention, so a real
            // name will sometimes look like it opens a sentence when it did not.
            .filter(([name, count]) => (midSentence.get(name) || 0) / count > 0.3)
            .sort((a, b) => b[1] - a[1])
            .slice(0, limit)
            .map(([name, count]) => `${name} (${count})`);
    }
}

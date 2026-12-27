/**
 * What the records are allowed to add to a picture.
 *
 * The agent's prompt asks for a quote behind every line; this is what happens
 * when it does not give one. The rule is the same as the appearance analyst's
 * and it lives in the same place — after the model, not in the asking — because
 * a model told not to invent is a model that still can.
 */
import { createCampaign, deleteCampaign } from '../../../src/db';
import { db } from '../../../src/db/client';
import { locationRepository } from '../../../src/db/repositories/LocationRepository';
import {
    normalizeSceneBrief,
    prepareSceneBrief,
    renderSceneMoment,
    subjectMoments,
    type SceneBrief
} from '../../../src/bard/agent/sceneBrief';
import { placeId, seedPlace } from '../../fixtures/entities';

const CAST = [{ name: 'Sephirot' }, { name: 'Il Retore delle Spore' }];

const line = (over: Record<string, unknown> = {}) => ({
    field: 'setting',
    value: 'a flooded ward lit by one lantern',
    evidence: 'the water was up to our knees and there was one lantern',
    source: 'transcript',
    session: '12',
    confidence: 'HIGH',
    ...over
});

describe('normalizeSceneBrief', () => {
    it('drops a line nobody can quote', () => {
        const brief = normalizeSceneBrief(CAST, {
            found: true,
            scene: [line(), line({ field: 'light', value: 'green', evidence: '  ' })],
            subjects: [],
            dialogue: [],
            not_recorded: []
        });

        expect(brief.scene.map(entry => entry.field)).toEqual(['setting']);
    });

    it('drops a field nobody offered', () => {
        const brief = normalizeSceneBrief(CAST, {
            found: true,
            // Plot is not a thing a picture can show, and it is not in the
            // vocabulary: an invention has nowhere to go.
            scene: [line({ field: 'plot_twist', value: 'the Retore was lying' })],
            subjects: [line({ field: 'motive', name: 'Sephirot' })],
            dialogue: [],
            not_recorded: []
        });

        expect(brief.scene).toEqual([]);
        expect(brief.subjects).toEqual([]);
        expect(brief.found).toBe(false);
    });

    it('drops somebody who is not in the picture', () => {
        const brief = normalizeSceneBrief(CAST, {
            found: true,
            scene: [],
            subjects: [
                line({ name: 'Astrid Foe', field: 'action', value: 'draws her sword' }),
                line({ name: 'sephirot', field: 'action', value: 'kneels in the water' }),
            ],
            dialogue: [],
            not_recorded: []
        });

        // Matched on the name the campaign uses, case aside; a stranger to this
        // frame cannot be given something to do in it.
        expect(brief.subjects).toEqual([expect.objectContaining({ name: 'Sephirot' })]);
    });

    it('says it found nothing when nothing survived, however sure the model was', () => {
        const brief = normalizeSceneBrief(CAST, {
            found: true,
            scene: [line({ evidence: '' })],
            subjects: [],
            dialogue: [],
            not_recorded: ['what the room looked like']
        });

        expect(brief.found).toBe(false);
        expect(brief.notRecorded).toEqual(['what the room looked like']);
    });
});

describe('what reaches the picture', () => {
    const brief: SceneBrief = normalizeSceneBrief(CAST, {
        found: true,
        scene: [
            line(),
            line({ field: 'mood', value: 'nobody moves', evidence: 'we all froze' }),
        ],
        subjects: [
            line({ name: 'Sephirot', field: 'action', value: 'kneels in the water' }),
            line({ name: 'Sephirot', field: 'state', value: 'covered in blood' }),
            line({ name: 'Il Retore delle Spore', field: 'expression', value: 'smiling' }),
        ],
        dialogue: [{
            speaker: 'Il Retore delle Spore',
            line: 'Ti aspettavo, Sephirot.',
            evidence: 'ti aspettavo, Sephirot',
            session: '12'
        }],
        not_recorded: []
    });

    it('composes the moment out of the fields, in one fixed order', () => {
        const moment = renderSceneMoment(brief)!;

        expect(moment.startsWith('MOMENT\n')).toBe(true);
        expect(moment).toContain('a flooded ward lit by one lantern');
        expect(moment).toContain('nobody moves');
    });

    it('never writes what was said into the picture', () => {
        const moment = renderSceneMoment(brief) ?? '';
        const moments = subjectMoments(brief);

        const everything = [moment, ...moments.values()].join('\n');
        // A quoted line in a prompt is an invitation to draw a speech bubble,
        // and the picture may hold no text at all.
        expect(everything).not.toContain('Ti aspettavo');
        // What survives of it is the face: this one was mid-sentence.
        expect(moments.get('Il Retore delle Spore')).toContain('mid-sentence');
    });

    it('gives each subject their own moment, state included', () => {
        const moments = subjectMoments(brief);

        expect(moments.get('Sephirot')).toContain('kneels in the water');
        expect(moments.get('Sephirot')).toContain('in this moment: covered in blood');
    });

    it('joins a subject\'s recorded lines as sentences, not as run-on full stops', () => {
        const moments = subjectMoments(brief);

        // The values are whole sentences and already end in one. Joined as they
        // came, this read «…un attacco violentissimo.. in this moment: Una
        // lanterna..», which is what the model was handed.
        for (const line of moments.values()) {
            expect(line).not.toContain('..');
        }
    });

    it('does not put somebody the records call dying mid-sentence', () => {
        const dying = normalizeSceneBrief(CAST, {
            found: true,
            scene: [],
            subjects: [{
                name: 'Sephirot', field: 'state', value: 'morente, la vista annebbiata',
                evidence: 'sei morente', source: 'transcript', session: '20', confidence: 'HIGH'
            }],
            // Their last words are in the transcript, which used to add «speaking»
            // to a face the same paragraph describes as unconscious.
            dialogue: [{
                speaker: 'Sephirot', line: 'Sono... sono morta',
                evidence: 'Sono morta', session: '20'
            }],
            not_recorded: []
        });

        expect(subjectMoments(dying).get('Sephirot')).not.toContain('mid-sentence');
    });

    it('adds nothing at all when the records held nothing', () => {
        const empty = normalizeSceneBrief(CAST, { found: false, scene: [], subjects: [], dialogue: [], not_recorded: [] });

        expect(renderSceneMoment(empty)).toBeNull();
        expect(subjectMoments(empty).size).toBe(0);
    });
});

/**
 * A request is several claims, and the answer is allowed to split.
 *
 * The prompt used to tell the model that if «this moment» was not held, it must set
 * `found` to false and return empty lists. A request always carries some staging
 * nobody spoke — «he steps back half a pace» — so the model read the whole sentence
 * as one claim, found it unrecorded, and threw away the meeting that *was* recorded
 * along with it. Measured twice on production: `not_recorded` filled, `scene` and
 * `subjects` empty, over transcript material that plainly holds a setting and a
 * focal moment.
 *
 * The guarantee never depended on that rule and does not now: it lives in
 * `normalizeSceneBrief`, per line, and every case above is about that.
 */
describe('the asking, where the granularity is set', () => {
    const prompt = () => prepareSceneBrief({
        campaignId: 1,
        request: 'Sephirot meets the Retore and steps back half a pace',
        cast: CAST.map(member => ({ ...member, kind: 'npc' as const }))
    }).userPrompt;

    it('asks for the recorded half and the absent half, not for one or the other', () => {
        expect(prompt()).toContain('A request is several claims, not one');
        expect(prompt()).toContain('never discard one you could, because another claim in the same sentence was invented');
    });

    it('no longer offers empty lists as the answer to a partly recorded moment', () => {
        expect(prompt()).not.toContain('set "found" to false and return empty lists');
        expect(prompt()).toContain('Empty lists are the right answer only when the records hold nothing at all');
    });

    it('still refuses reconstruction, which is the part that must not soften', () => {
        expect(prompt()).toContain('Never reconstruct a claim you could not find');
        expect(prompt()).toContain('Every line needs "evidence"');
    });
});

/**
 * A real quote, paraphrased into something else.
 *
 * The evidence filter in `normalizeSceneBrief` proves a quote exists. It cannot prove
 * the value follows from it, and that gap was measured on production: the table's own
 * recording says a fungal mass «is as if seated on the body, although it GREW OUT of
 * it […] but the legs disperse», and the brief reported `pose: sitting cross-legged on
 * a corpse` at HIGH confidence. Same sentence, two entirely different pictures — and
 * the picture bought was the wrong one.
 *
 * Nothing downstream can catch this, so the asking has to.
 */
describe('a value that says more than its evidence', () => {
    const prompt = () => prepareSceneBrief({
        campaignId: 1,
        request: 'the Retore greets them',
        cast: CAST.map(member => ({ ...member, kind: 'npc' as const }))
    }).userPrompt;

    it('forbids dropping the hedge that carries the meaning', () => {
        expect(prompt()).toContain('The "value" may never say more than its "evidence" says');
        expect(prompt()).toContain('an invention wearing a real quote');
    });

    it('caps a simile below HIGH, which is where this one slipped through', () => {
        expect(prompt()).toContain('A simile, a hedge or anything you had to infer is MEDIUM at most');
    });

    it('refuses to build one room out of two', () => {
        // The same session described a bright marble room somebody looked INTO and an
        // operating room they stood in; the brief fused them and called it HIGH.
        expect(prompt()).toContain('One "setting", one place');
        expect(prompt()).toContain('never merge them into a room that never existed');
    });
});

/**
 * Finding a scene by what was said in it, not only by who was in it.
 *
 * `search_transcripts` matches a literal substring of speech, and the prompt told the
 * agent to call it «for each name above, and for the place». A master narrating says
 * «vedete», «il corpo», «l'altare» and names nobody — so on a real fight the agent
 * made eight searches, read seventeen thousand characters, and never touched the rows
 * that described the columns, the altar or the blow, because none of them contains a
 * name. Thirty-eight fields came back as unrecorded.
 */
describe('what the agent is told to search for', () => {
    const prompt = () => prepareSceneBrief({
        campaignId: 1,
        request: 'the party fights the Pale Lady before the altar',
        cast: CAST.map(member => ({ ...member, kind: 'npc' as const }))
    }).userPrompt;

    it('asks for the words of the moment, not only for the names', () => {
        expect(prompt()).toContain('for the WORDS of the moment itself');
        expect(prompt()).toContain('the staging is usually found by its own words');
    });

    it('still asks for the names first, which is how a subject is found at all', () => {
        expect(prompt()).toContain('Call search_transcripts for each name above');
    });

    it('stops it spending a search on a place the recordings already name', () => {
        // The budget is eight calls, and on a five-subject scene the names alone ate all
        // of it: every one of the seven scene fields came back «not recorded» while the
        // subject fields came back full, so the composed prompt had no setting in it.
        // Where the table was standing is stamped on every recording and described in
        // the atlas — both free — so it is handed over rather than hunted for.
        expect(prompt()).toContain('Where it happened is given to you above when the'
            + ' records know it: do not spend a search establishing it');
    });
});


/**
 * Which description of a place a moment is drawn against.
 *
 * The atlas row is the place's state **today** — everything that ever happened
 * there, summed — and handing it to a past moment describes the rubble while asking
 * for the fight that made it. Measured: the room this fight is in reads «i quattro
 * pilastri sono ormai crollati» and the picture came back with plain columns and no
 * circle, while the history for the same room, at the same evening, still said
 * «quattro colonne intagliate con corpi urlanti e un altare circondato da un cerchio
 * arcano luminescente».
 */
describe('the place as it stood at the moment', () => {
    let campaignId: number;

    const session = (sessionId: string, number: number) =>
        db.prepare('INSERT INTO sessions (session_id, session_number, campaign_id) VALUES (?, ?, ?)')
            .run(sessionId, number, campaignId);

    const recording = (sessionId: string, timestamp: number, micro: string, present: string) =>
        db.prepare(`
            INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status,
                                    transcription_text, present_npcs, macro_location, micro_location)
            VALUES (?, ?, ?, ?, ?, 'PROCESSED', ?, ?, 'Famine', ?)
        `).run(sessionId, `${sessionId}-${timestamp}.flac`, '/tmp/x.flac', 'u1', timestamp,
            'qualcosa fu detto', present, micro);

    beforeAll(() => {
        campaignId = createCampaign('Test Place As It Was', 'test-guild-place');
        session('place-a', 10);
        session('place-b', 11);
        recording('place-a', 100, 'Rovine', '["Dama Pallida"]');
        recording('place-b', 200, 'Rovine', '["Dama Pallida"]');

        // The place exists in the atlas: an event is written against its row.
        seedPlace(campaignId, 'Famine', 'Rovine', 'Rovine sotto Famine.');
        // What the room was: written when the party walked into it.
        locationRepository.addAtlasEvent(placeId(campaignId, 'Famine', 'Rovine'), 'place-a',
            'Sala cerimoniale a terrazzamenti concentrici, dominata da quattro colonne'
            + ' intagliate con corpi urlanti e un altare circondato da un cerchio arcano'
            + ' luminescente.', 'UPDATE');
        // What changed: the outcome of the very moment we are drawing.
        locationRepository.addAtlasEvent(placeId(campaignId, 'Famine', 'Rovine'), 'place-b',
            'I quattro pilastri sono crollati.', 'UPDATE');
    });

    afterAll(() => {
        try { deleteCampaign(campaignId); } catch { /* already gone */ }
    });

    it('draws the room that was there, not the rubble the moment left behind', () => {
        const prompt = prepareSceneBrief({
            campaignId,
            request: 'the party fights the Pale Lady',
            cast: [{ name: 'Dama Pallida', kind: 'npc' as const }]
        }).userPrompt;

        expect(prompt).toContain('quattro colonne intagliate con corpi urlanti');
        expect(prompt).not.toContain('sono crollati');
    });
});

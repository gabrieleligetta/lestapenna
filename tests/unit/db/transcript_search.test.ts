/**
 * Mining the raw recordings for what was actually said about a subject.
 *
 * The RAG holds cards and summaries — prose written *about* a session. The
 * sentence where somebody said what an NPC looks like survives only in the
 * transcript, which is why this lookup exists at all.
 */
import { createCampaign, deleteCampaign } from '../../../src/db';
import { db } from '../../../src/db/client';
import { recordingRepository } from '../../../src/db/repositories/RecordingRepository';

describe('transcript search', () => {
    let campaignId: number;

    beforeAll(() => {
        campaignId = createCampaign('Test Transcript Search', 'test-guild');

        db.prepare('INSERT INTO sessions (session_id, session_number, campaign_id) VALUES (?, ?, ?)')
            .run('sess-a', 11, campaignId);
        db.prepare('INSERT INTO sessions (session_id, session_number, campaign_id) VALUES (?, ?, ?)')
            .run('sess-b', 12, campaignId);
        db.prepare('INSERT INTO sessions (session_id, session_number, campaign_id) VALUES (?, ?, ?)')
            .run('sess-c', 13, campaignId);

        const add = (sessionId: string, timestamp: number, text: string, present: string | null) => {
            db.prepare(`
                INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status, transcription_text, present_npcs)
                VALUES (?, ?, ?, ?, ?, 'PROCESSED', ?, ?)
            `).run(sessionId, `${sessionId}-${timestamp}.flac`, '/tmp/x.flac', 'u1', timestamp, text, present);
        };

        add('sess-a', 1000, `${'x'.repeat(2000)} Astrid Foe entra: ha i capelli bianchi e un'armatura da Vergine di Ferro. ${'y'.repeat(2000)}`, 'Astrid Foe');
        add('sess-b', 2000, 'Parliamo del prezzo con la Signorina Faux.', 'Astrid Foe');
        add('sess-b', 3000, 'Nessuno di rilevante in questa scena.', null);

        // The gift is told once, early. Everything after it is an evening of
        // chatter that happens to say the same name.
        add('sess-a', 900, 'Tabita gli ha regalato Kishot quando la sabbia si è alzata.', null);
        for (let i = 0; i < 6; i += 1) {
            add('sess-c', 5000 + i, `Kishot fa la guardia, turno ${i}.`, null);
        }

        // One evening, three mentions: the account is the first and the longest.
        add('sess-b', 4000, `Gorm racconta tutto: ${'z'.repeat(1200)} e consegna la lettera.`, null);
        add('sess-b', 4100, 'Gorm annuisce.', null);
        add('sess-b', 4200, 'Gorm esce.', null);
    });

    afterAll(() => {
        try { deleteCampaign(campaignId); } catch { /* already gone */ }
    });

    test('returns the words around the mention, not the head of a half-hour recording', () => {
        const passages = recordingRepository.searchTranscripts(campaignId, 'Astrid Foe', 5);
        const described = passages.find(passage => passage.session_number === 11)!;

        expect(described.excerpt).toContain('capelli bianchi');
        expect(described.excerpt.length).toBeLessThan(1000);
    });

    test('counts a scene where the subject was on stage without being named again', () => {
        const passages = recordingRepository.searchTranscripts(campaignId, 'Astrid Foe', 5);

        expect(passages.map(passage => passage.session_number).sort()).toEqual([11, 12]);
    });

    test('a recording that says the name outranks a newer one that merely had them on stage', () => {
        // The newer row matches only through `present_npcs`, so it has no
        // mention to quote and its excerpt is the head of an arbitrary file.
        // Ranking it first is how a scene agent ends up with nothing to read.
        const passages = recordingRepository.searchTranscripts(campaignId, 'Astrid Foe', 5);

        expect(passages[0].timestamp).toBe(1000);
        expect(passages[0].excerpt).toContain('capelli bianchi');
    });

    test('a moment told in an early session is not buried by six passages from the newest', () => {
        const passages = recordingRepository.searchTranscripts(campaignId, 'Kishot', 6);

        expect(passages.some(passage => passage.excerpt.includes('la sabbia si è alzata'))).toBe(true);
        expect(new Set(passages.map(passage => passage.session_number)).size).toBeGreaterThan(1);
    });

    test('within one evening the cap keeps the recording with something in it, not the latest', () => {
        // Ranked by time, an account given at the start of the session loses its
        // own evening to two later one-liners that happen to say the same name.
        const passages = recordingRepository.searchTranscripts(campaignId, 'Gorm', 2);

        expect(passages.some(passage => passage.excerpt.includes('racconta tutto'))).toBe(true);
        expect(passages.some(passage => passage.excerpt.includes('esce'))).toBe(false);
    });

    test('the passages left over by the per-session cap fill the tail rather than being dropped', () => {
        // Only one session speaks this name, so a short answer would be worse
        // than a lopsided one.
        const passages = recordingRepository.searchTranscripts(campaignId, 'turno', 4);

        expect(passages).toHaveLength(4);
        expect(passages.every(passage => passage.session_number === 13)).toBe(true);
    });

    test('wildcards in a name are matched literally, not as a pattern', () => {
        // Without ESCAPE this returns every transcript in the campaign, and the
        // dossier gets built from scenes the subject was never in.
        expect(recordingRepository.searchTranscripts(campaignId, '%', 5)).toEqual([]);
        expect(recordingRepository.searchTranscripts(campaignId, '_', 5)).toEqual([]);
    });

    test('an empty term asks for nothing and gets nothing', () => {
        expect(recordingRepository.searchTranscripts(campaignId, '   ', 5)).toEqual([]);
    });

    test('another campaign\'s recordings are never returned', () => {
        const other = createCampaign('Other Table', 'other-guild');
        try {
            expect(recordingRepository.searchTranscripts(other, 'Astrid Foe', 5)).toEqual([]);
        } finally {
            try { deleteCampaign(other); } catch { /* already gone */ }
        }
    });
});

/**
 * Reaching a subject the transcript calls something else.
 *
 * The search was anchored to the exact word asked for, and the recordings are not.
 * Measured on a production campaign: the register calls her «Dama Pallida», every one
 * of the 853 recordings of the two evenings she was fought tags her «Dama Bianca», and
 * the scene agent reported the fight as unrecorded — accurately, for what it was shown.
 * The register already knew both names; nothing asked it.
 */
describe('transcript search: the names the register knows', () => {
    let campaignId: number;

    const addSession = (sessionId: string, number: number) =>
        db.prepare('INSERT INTO sessions (session_id, session_number, campaign_id) VALUES (?, ?, ?)')
            .run(sessionId, number, campaignId);

    const add = (sessionId: string, timestamp: number, text: string, present: string | null, speaker: string | null = null) =>
        db.prepare(`
            INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status,
                                    transcription_text, present_npcs, character_name_snapshot)
            VALUES (?, ?, ?, ?, ?, 'PROCESSED', ?, ?, ?)
        `).run(sessionId, `${sessionId}-${timestamp}.flac`, '/tmp/x.flac', 'u1', timestamp, text, present, speaker);

    beforeAll(() => {
        campaignId = createCampaign('Test Register Names', 'test-guild-names');
        addSession('reg-a', 11);
        addSession('reg-b', 12);

        db.prepare('INSERT INTO npc_dossier (campaign_id, name, aliases) VALUES (?, ?, ?)')
            .run(campaignId, 'Dama Pallida', 'Angelo della Carestia,Dama Bianca');

        // The evening of the fight. Nobody says her register name: the master narrates,
        // and what carries her identity is the column recording who was on stage.
        add('reg-a', 100, `Vedete il corpo tagliato in diagonale davanti all'altare. ${'x'.repeat(600)}`, '["Dama Bianca"]');
        add('reg-a', 200, 'Le colonne crollano e la luce si spegne.', '["Dama Bianca"]');

        // An evening that merely names her, in an aside about a book.
        add('reg-b', 300, 'Comunque la Dama Pallida di cui parlava il libro, dicevo.', null);

        // Whole word against substring: the axe against the pass she was allowed.
        add('reg-b', 400, 'Piero solleva l\'ascia bipenne sopra la testa.', null);
        add('reg-b', 410, 'Il lasciapassare non basta, lasciate perdere e lasciamo stare.', null);

        // The party is never listed in present_npcs — the analyst is told not to — so a
        // player character exists in these recordings only as the speaker of their lines.
        add('reg-b', 500, 'Accendo il sigaro e tiro i dadi sul tavolo.', null, 'Kanuii');
    });

    afterAll(() => {
        try { deleteCampaign(campaignId); } catch { /* already gone */ }
    });

    test('reaches the evening the transcript tags with another of her names', () => {
        const passages = recordingRepository.searchTranscripts(campaignId, 'Dama Pallida', 6);

        expect(passages.map(passage => passage.session_number)).toContain(11);
        expect(passages.some(passage => passage.excerpt.includes('tagliato in diagonale'))).toBe(true);
    });

    test('a whole word outranks the longer words that merely contain it', () => {
        const passages = recordingRepository.searchTranscripts(campaignId, 'ascia', 2);

        expect(passages[0].excerpt).toContain('ascia bipenne');
    });

    test('but it stays a preference: a term that only ever occurs inside a word still answers', () => {
        expect(recordingRepository.searchTranscripts(campaignId, 'passare', 2)).toHaveLength(1);
    });

    test('widening the names does not widen the words: the spoken text stays literal', () => {
        // «Dama Bianca» is one of her names, so it reaches her scenes through
        // `present_npcs`. It must not start matching sentences that merely say «dama».
        const passages = recordingRepository.searchTranscripts(campaignId, 'Angelo della Carestia', 6);

        expect(passages.every(passage => !passage.excerpt.includes('lasciapassare'))).toBe(true);
        expect(passages.map(passage => passage.session_number)).toContain(11);
    });

    test('finds a player character through the lines they spoke, since nothing names them', () => {
        // «Kanuii» matched zero of a campaign's 8.119 recordings: nobody at a table says
        // their own character's name, and the party is deliberately absent from present_npcs.
        const passages = recordingRepository.searchTranscripts(campaignId, 'Kanuii', 6);

        expect(passages.some(passage => passage.excerpt.includes('sigaro'))).toBe(true);
    });

    test('reads the evening the caller asks for, not the one that says the name loudest', () => {
        // Without the session number the anchor is the campaign's longest mention, which
        // here is the aside about the book — the wrong evening, told at length.
        const asked = recordingRepository.transcriptSessionAround(campaignId, 'Dama Pallida', 11);
        expect(asked?.session_number).toBe(11);

        const unasked = recordingRepository.transcriptSessionAround(campaignId, 'Dama Pallida');
        expect(unasked?.session_number).toBe(12);
    });

    test('reads the evening she was on stage even when the phrase is never spoken there', () => {
        const found = recordingRepository.transcriptSessionAround(campaignId, 'Dama Pallida', 11);

        expect(found?.entries.some(entry => entry.transcription_text?.includes('altare'))).toBe(true);
    });
});

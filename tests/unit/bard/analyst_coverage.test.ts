import { applyCoverageVerdicts, coverageVerificationPrompt, validateAnalystCoverage } from '../../../src/bard/agent/analystCoverage';

const transcript = `
--- SCENE CHANGE: [Caelum] - [Locanda di Bartolomeo] ---
[DM] Il gruppo fa colazione e prepara il viaggio.
--- SCENE CHANGE: [Caelum] - [Ateneo di Caelum] ---
[DM] Yvonne vi fornisce la mappa delle province e il lasciapassare imperiale.
[Kanuii] Prendiamo altre cinque razioni per il viaggio.
[DM] Costano sette monete d'oro e mezzo in tutto.
--- SCENE CHANGE: [Caelum] - [Palazzo Imperiale] ---
[DM] L'armistizio con il Regno di Al-Ajanib resta fragile.
`;

function incompleteOutput(): any {
    return {
        loot: [{ name: "Monete d'oro", quantity: 800 }],
        artifacts: [{
            name: 'Pegno di casata (anello a farfalla)',
            owner_name: "L'imperatore di Caelum",
            description: 'Una seconda copia viene forgiata e donata a Yvonne.'
        }],
        faction_updates: [{ id: 'imp01', name: 'Impero di Caelum' }],
        world_events: [{ event: "L'armistizio con il Regno di Al-Ajanib resta fragile." }],
        travel_sequence: [
            { macro: 'Caelum', micro: 'Locanda di Bartolomeo' },
            { macro: 'Caelum', micro: 'Ateneo' },
            { macro: 'Caelum', micro: 'Palazzo Imperiale' },
        ],
        location_updates: [{ macro: 'Caelum', micro: 'Palazzo Imperiale', description: 'Sala del trono.' }],
    };
}

const factions = [
    { id: 'party', name: 'I Reduci', isParty: true },
    { id: 'imp01', name: 'Impero di Caelum' },
    { id: 'aja01', name: 'Regno di Al-Ajanib' },
];

describe('Analyst weak-register coverage guard', () => {
    it('requires named monster combatants to be physically present but keeps remote lore remote', () => {
        const output = {
            loot: [], artifacts: [], faction_updates: [], travel_sequence: [], location_updates: [],
            present_npcs: ['Helena'],
            monsters: [{ name: 'Condanna' }, { name: 'Contagio' }, { name: 'Scheletri' }],
            npc_events: [
                { name: 'Condanna', type: 'COMBAT', event: 'Attacca il gruppo.' },
                { name: 'Contagio', type: 'COMBAT', event: 'Combatte contro il gruppo.' },
                { name: 'Cassandra', type: 'FIRST_APPEARANCE', event: 'Comunica in sogno.' },
            ],
            npc_dossier_updates: [{ name: 'Cassandra', description: 'Una voce incontrata in sogno.' }],
        };

        const issues = validateAnalystCoverage(output, { transcript: '', factions: [] });

        expect(issues).toEqual([
            expect.stringContaining('Condanna, Contagio'),
        ]);
        expect(issues.join(' ')).not.toContain('Cassandra');
        expect(issues.join(' ')).not.toContain('Scheletri');
    });

    it('requires every first appearance to carry the dossier that creates the NPC', () => {
        const output = {
            loot: [], artifacts: [], faction_updates: [], travel_sequence: [], location_updates: [],
            present_npcs: [], monsters: [], npc_dossier_updates: [],
            npc_events: [{ name: 'Cassandra', type: 'FIRST_APPEARANCE', event: 'Parla al gruppo in sogno.' }],
        };

        expect(validateAnalystCoverage(output, { transcript: '', factions: [] })).toEqual([
            expect.stringContaining('Cassandra'),
        ]);
    });

    it('reports the S2-style omissions using evidence already present in the transcript/output', () => {
        const issues = validateAnalystCoverage(incompleteOutput(), { transcript, factions });

        expect(issues).toEqual(expect.arrayContaining([
            expect.stringContaining('map/navigation chart'),
            expect.stringContaining('travel pass/permit'),
            expect.stringContaining('Locanda di Bartolomeo'),
            expect.stringContaining('Ateneo'),
            expect.stringContaining('Regno di Al-Ajanib'),
            expect.stringContaining('distinct physical copy'),
        ]));
        expect(issues.some(issue => issue.includes('I Reduci'))).toBe(false);
    });

    it('accepts canonical aliases and separate physical copies once every register is covered', () => {
        const output = incompleteOutput();
        output.loot.push(
            { name: 'Razioni da viaggio', quantity: 5 },
            { name: 'Mappa delle province e lasciapassare imperiale', quantity: 1 },
        );
        output.faction_updates.push({ id: 'aja01', name: 'Regno di Al-Ajanib' });
        output.location_updates.unshift(
            { macro: 'Caelum', micro: 'Locanda di Bartolomeo', description: 'Colazione.' },
            { macro: 'Caelum', micro: 'Ateneo di Caelum', description: 'Mappe e pergamene.' },
        );
        output.artifacts.push({
            name: 'Anello illusorio donato a Yvonne',
            owner_name: 'Yvonne Delacroix',
            description: 'Secondo esemplare del pegno a farfalla.'
        });

        expect(validateAnalystCoverage(output, { transcript, factions })).toEqual([]);
    });

    it('does not turn a mere shopping discussion into confirmed loot', () => {
        const discussion = '[Kanuii] Vorrei comprare delle razioni.\n[Tommy] Forse ci serve una mappa.';
        expect(validateAnalystCoverage({
            loot: [], artifacts: [], faction_updates: [], travel_sequence: [], location_updates: []
        }, { transcript: discussion, factions: [] })).toEqual([]);
    });

    it('grounds a long ASR turn to the exact acquisition clauses', () => {
        const longTurn = `[Tommy] Sì, ti racconto. Mi aiuterò con questo bellissimo rotolo di pergamena. `
            + `Ci siamo preparati un pochettino con gli oggetti e con un anello già posseduto. `
            + `L'imperatore ci ha fatto arrivare le monete e le risorse richieste, tra cui una mappa delle province. `
            + `Abbiamo fatto un paio di pozioni e siamo tornati in taverna.`;
        const issues = validateAnalystCoverage({
            loot: [{ name: 'Monete d’oro' }], artifacts: [], faction_updates: [],
            travel_sequence: [], location_updates: []
        }, { transcript: longTurn, factions: [] });

        const map = issues.find(issue => issue.includes('map/navigation chart'));
        const potion = issues.find(issue => issue.includes('potion'));
        expect(map).toContain('fatto arrivare');
        expect(map).toContain('mappa delle province');
        expect(potion).toContain('fatto un paio di pozioni');
        expect(issues.join(' ')).not.toContain('bellissimo rotolo');
    });

    it('does not bind an old item to an unrelated preparation verb in the same long turn', () => {
        const oldInventory = `[Tommy] Ci siamo preparati per il viaggio con gli oggetti che avevamo già.
        Più tardi ho mostrato la vecchia pozione e la mappa che portavo nello zaino.`;
        expect(validateAnalystCoverage({
            loot: [], artifacts: [], faction_updates: [], travel_sequence: [], location_updates: []
        }, { transcript: oldInventory, factions: [] })).toEqual([]);
    });

    it('does not turn an explicit previous-session recap into current loot', () => {
        const previousSessionRecap = `[Tommy] Sì, l'abbiamo fatto ieri in effetti. Allora, ti racconto. `
            + `Siamo andati dall'imperatore e poi all'Ateneo. L'imperatore ci ha fatto arrivare le monete, `
            + `tra cui una mappa. Abbiamo fatto un paio di pozioni e comprato le razioni. `
            + `Questo è quanto: abbiamo finito la giocata tornando in taverna, e ora sei arrivato tu.`;

        expect(validateAnalystCoverage({
            loot: [], artifacts: [], faction_updates: [], travel_sequence: [], location_updates: []
        }, { transcript: previousSessionRecap, factions: [] })).toEqual([]);
    });
});

describe('the coverage check is a question with verdicts, not an order', () => {
    // Session 22: the master's out-of-character remark about a shared image was read as a map
    // acquired, the loop demanded the fix, and the model invented «Mappa dell'area».
    const offGame = "[Dungeon Master] Sì, purtroppo la risoluzione della mappa fa un po' schifo, ma questo ho trovato.";

    it('still notices the keyword, which is what makes it worth asking', () => {
        const issues = validateAnalystCoverage({ loot: [] }, { transcript: offGame });
        expect(issues.some(issue => issue.includes('map/navigation chart'))).toBe(true);
    });

    it('asks every point by number, with the extraction beside it and declining spelled out', () => {
        const prompt = coverageVerificationPrompt(['gap one', 'gap two'], { loot: [] });
        expect(prompt).toContain('1. gap one');
        expect(prompt).toContain('2. gap two');
        expect(prompt).toContain('"not_in_game"');
        expect(prompt).toContain('{"loot":[]}');
    });

    it('adds only what an "added" verdict quotes, and keeps the rest of the extraction', () => {
        const extraction = { loot: [], faction_updates: [{ name: 'Impero di Caelum' }], log: ['kept'] };
        const { output, added, declined } = applyCoverageVerdicts(extraction, [
            { point: 1, verdict: 'not_in_game', evidence: 'la risoluzione della mappa fa un po\' schifo' },
            { point: 2, verdict: 'added', evidence: 'il Culto di Tyr vi accoglie', additions: { faction_updates: [{ name: 'Culto di Tyr' }] } },
        ]);
        expect(output.loot).toEqual([]);
        expect(output.faction_updates.map((f: any) => f.name)).toEqual(['Impero di Caelum', 'Culto di Tyr']);
        expect(output.log).toEqual(['kept']);
        expect([added, declined]).toEqual([1, 1]);
    });

    it('discards an addition with no quote behind it', () => {
        const { output, discarded } = applyCoverageVerdicts({ loot: [] }, [
            { point: 1, verdict: 'added', evidence: '  ', additions: { loot: [{ name: 'Mappa dell\'area' }] } },
        ]);
        expect(output.loot).toEqual([]);
        expect(discarded).toBe(1);
    });

    it('never writes outside the registers the check can flag', () => {
        const { output } = applyCoverageVerdicts({ quests: [] }, [
            { point: 1, verdict: 'added', evidence: 'quoted', additions: { quests: [{ title: 'Smuggled' }] } as any },
        ]);
        expect(output.quests).toEqual([]);
    });

    it('leaves the extraction alone when the answer carries no verdicts at all', () => {
        const extraction = { loot: [{ name: 'Due bottiglie di vino' }] };
        expect(applyCoverageVerdicts(extraction, undefined).output).toEqual(extraction);
    });
});

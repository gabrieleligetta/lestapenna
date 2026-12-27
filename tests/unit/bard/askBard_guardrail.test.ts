/**
 * A non-negotiable guardrail for askBard's tool-calling layer (the "Chiara Poggi"
 * case): the Bardo must NEVER use web search
 * or general/real-world knowledge to answer about entities absent from the campaign.
 * Here we verify structurally that (1) no exposed tool touches
 * the internet/general knowledge, and (2) the agentic prompt explicitly restates
 * the guardrail and is actually passed to the harness — a real
 * behavioural end-to-end test would need a real model, unsuited to CI.
 */
import { jest } from '@jest/globals';

const mockGenerateJson: any = jest.fn();
jest.mock('../../../src/bard/llm/generate', () => ({
    generateJson: (...args: unknown[]) => mockGenerateJson(...args)
}));

jest.mock('../../../src/bard/llm/embeddings', () => ({
    embedText: (jest.fn() as any).mockResolvedValue(new Array(768).fill(0.01)),
    embedTexts: (jest.fn() as any).mockResolvedValue([])
}));

jest.mock('../../../src/bard/config', () => ({
    EMBEDDING_MODEL_OLLAMA: 'nomic-embed-text',
    getChatClient: (jest.fn() as any).mockResolvedValue({ client: {}, model: 'gemini-3-flash-preview', provider: 'gemini' })
}));

const mockRunAgent: any = jest.fn();
jest.mock('../../../src/bard/agent/runtime', () => ({
    runAgent: (...args: unknown[]) => mockRunAgent(...args)
}));

import { askBard } from '../../../src/bard/rag/search';
import { createBardoTools } from '../../../src/bard/agent/tools';
import { BARD_AGENTIC_PROMPT, RAG_QUERY_GENERATION_PROMPT } from '../../../src/bard/prompts';
import { campaignRepository } from '../../../src/db/repositories/CampaignRepository';
import { npcRepository } from '../../../src/db/repositories/NpcRepository';
import { artifactRepository } from '../../../src/db/repositories/ArtifactRepository';
import { entityProfileRepository } from '../../../src/db/repositories/EntityProfileRepository';
import { createCampaign, deleteCampaign, db } from '../../../src/db';
import type { PersonAppearance, ObjectAppearance } from '../../../src/db/types';
import { seedNpc } from '../../fixtures/entities';

const GUILD = 'test_guild_askbard_guardrail';
let campaignId: number;

describe('askBard guardrail — no web search, no general knowledge', () => {
    beforeAll(() => {
        campaignId = campaignRepository.createCampaign(GUILD, 'Guardrail Campaign');
    });

    afterAll(() => {
        db.prepare('DELETE FROM ai_usage_log WHERE campaign_id = ?').run(campaignId);
        db.prepare('DELETE FROM campaigns WHERE id = ?').run(campaignId);
    });

    beforeEach(() => {
        mockGenerateJson.mockReset();
        mockRunAgent.mockReset();
    });

    it('no tool exposed to the Bard touches the internet or general knowledge', () => {
        const tools = createBardoTools(campaignId);
        const names = tools.map(t => t.name);

        expect(names.length).toBeGreaterThan(0);
        for (const name of names) {
            expect(name.toLowerCase()).not.toMatch(/web|internet|browse|google|search_online|external/);
        }
        // Lookups over the campaign's own records only (DB + internal historical RAG).
        expect(names).toEqual(expect.arrayContaining([
            'get_campaign_snapshot', 'find_entities', 'get_entity_history',
            'get_open_quests', 'get_npc_dossier', 'resolve_entity',
            'search_historical_rag', 'get_last_session_recap'
        ]));
    });

    it('the agentic prompt states the no-invention/no-web guardrail explicitly', () => {
        const prompt = BARD_AGENTIC_PROMPT('atmosfera', '', 'contesto');
        expect(prompt).toMatch(/NEVER use general\/real-world knowledge/i);
        expect(prompt).toMatch(/no web search capability/i);
        expect(prompt).toMatch(/you don't know this character\/place\/thing/i);
    });

    it('askBard passes the guardrail into the agentic harness actual systemPrompt', async () => {
        mockGenerateJson.mockResolvedValue({
            content: '', parsed: { queries: ['chiara poggi'], wantsLastSessionRecap: false },
            provider: 'gemini', model: 'gemini-3-flash-preview',
            usage: { input: 10, output: 5, cached: 0 }, latencyMs: 1
        });
        mockRunAgent.mockResolvedValue({
            output: { answer: "Non conosco questo nome nei registri della campagna." },
            transcript: [], turns: 1,
            usage: { input: 10, output: 5, inputChars: 0, outputChars: 0, cached: 0 }
        });

        const result = await askBard(campaignId, 'Chi è Chiara Poggi?', []);

        expect(result.answer).toContain('Non conosco questo nome');
        expect(mockRunAgent).toHaveBeenCalledTimes(1);
        const callArgs: any = mockRunAgent.mock.calls[0][0];
        expect(callArgs.systemPrompt).toMatch(/NEVER use general\/real-world knowledge/i);
        expect(callArgs.tools.map((t: any) => t.name)).toContain('get_npc_dossier');
    });

    /**
     * The second half of the same guardrail, and the one that failed in
     * production. The "Chiara Poggi" case is a name the campaign never mentions;
     * this is a subject it mentions constantly while never describing her face.
     * Asked what Astrid Foe looks like, the Bard returned a tiefling with ram
     * horns, gold eyes and a scar — none of it in any record. Plenty of material
     * *about* her had been retrieved, which is exactly what made the answer feel
     * grounded to a model with one free-text field to fill.
     */
    describe('a question the records cannot answer', () => {
        it('gives the model somewhere to put "not recorded" instead of a description', () => {
            const prompt = BARD_AGENTIC_PROMPT('atmosfera', '', 'contesto');

            expect(prompt).toMatch(/"grounded"/);
            expect(prompt).toMatch(/"missing"/);
            expect(prompt).toMatch(/is not material about every aspect/i);
        });

        it('keeps the persona away from the facts', () => {
            const prompt = BARD_AGENTIC_PROMPT('You are a cheerful, slightly tipsy bard.', '', 'contesto');

            // The voice may stay; what it is allowed to do is now bounded, and
            // bounded in the first line rather than in the middle of a list.
            expect(prompt).toContain('You are a cheerful, slightly tipsy bard.');
            expect(prompt).toMatch(/VOICE APPLIES TO WORDING ONLY/i);
        });

        it('requires the persona to color a "records are silent" answer too, not just a grounded one', () => {
            const prompt = BARD_AGENTIC_PROMPT('You are a cheerful, slightly tipsy bard.', '', 'contesto');

            // A silent-records answer must still be delivered in character —
            // this is what keeps a heavily-grounded answer from reading flat.
            expect(prompt).toMatch(/delivers, in character/i);
            expect(prompt).not.toMatch(/however flat/i);
        });

        it('reports the gap back to the caller rather than swallowing it', async () => {
            mockGenerateJson.mockResolvedValue({
                content: '', parsed: { queries: ['Astrid Foe aspetto capelli volto'], wantsLastSessionRecap: false },
                provider: 'gemini', model: 'gemini-3-flash-preview',
                usage: { input: 10, output: 5, cached: 0 }, latencyMs: 1
            });
            mockRunAgent.mockResolvedValue({
                output: {
                    answer: 'I registri non descrivono il suo aspetto fisico.',
                    grounded: false,
                    missing: ['aspetto fisico', '   ', 42]
                },
                transcript: [], turns: 1,
                usage: { input: 10, output: 5, inputChars: 0, outputChars: 0, cached: 0 }
            });

            const result = await askBard(campaignId, 'Mi descrivi fisicamente Astrid Foe?', []);

            expect(result.grounded).toBe(false);
            expect(result.missing).toEqual(['aspetto fisico']);
        });

        it('does not claim groundedness the model never declared', async () => {
            mockGenerateJson.mockResolvedValue({
                content: '', parsed: { queries: ['x'], wantsLastSessionRecap: false },
                provider: 'gemini', model: 'gemini-3-flash-preview',
                usage: { input: 10, output: 5, cached: 0 }, latencyMs: 1
            });
            mockRunAgent.mockResolvedValue({
                output: { answer: 'Una risposta qualunque.' },
                transcript: [], turns: 1,
                usage: { input: 10, output: 5, inputChars: 0, outputChars: 0, cached: 0 }
            });

            const result = await askBard(campaignId, 'Qualcosa?', []);

            expect(result.grounded).toBeNull();
            expect(result.missing).toEqual([]);
        });

        it('asks the retriever for the attribute, not only for the name', () => {
            // "Astrid Foe" alone retrieves every scene she was in, none of which
            // may describe her — an empty context that reads as a full one.
            const prompt = RAG_QUERY_GENERATION_PROMPT('', 'mi descrivi fisicamente Astrid Foe?');

            expect(prompt).toMatch(/ATTRIBUTE/);
            expect(prompt).toMatch(/what they look like/i);
        });
    });
});

/**
 * The half of the Astrid Foe fix the guardrail above cannot cover on its own:
 * the structured, sourced appearance card (`entity_profile`) must actually reach
 * the Bard's context. Without it the prompt can forbid invention all it likes —
 * the model still has nothing to ground on and confabulates. These check the
 * injection structurally (no real model): the profile the sheet renders is in
 * the systemPrompt that reaches `runAgent`, for every entity type that holds one.
 */
describe('askBard surfaces the recorded appearance profile', () => {
    const GUILD = 'test_guild_askbard_profile';
    let campaignId: number;

    beforeAll(() => {
        campaignId = createCampaign(GUILD, 'Profile Surfacing Campaign');

        // NPC: a dossier with no appearance in its description (the bug's setup),
        // plus a hand-written entity_profile the Bard must now see.
        seedNpc(campaignId, 'Astrid Foe', 'Comandante delle Vergini di Ferro.', 'Capo delle Guardie', 'ALIVE');
        const npc = npcRepository.findNpcByName(campaignId, 'Astrid Foe');
        const npcKey = npc?.short_id;
        if (npcKey) {
            entityProfileRepository.upsert({
                campaign_id: campaignId,
                entity_type: 'npc',
                entity_key: npcKey,
                appearance: {
                    hair: { colour: 'white as ice', length: 'short', style: 'bob' },
                    eyes: 'golden',
                    weapons: ['rapier'],
                    insignia: 'stag'
                } as PersonAppearance,
                personality: { temperament: 'cold detachment', manner: 'rigid etiquette' },
                // A manual write claims exactly these paths; without them the
                // passed appearance is ignored and appearance_text stays null.
                manualFields: [
                    'hair.colour', 'hair.length', 'hair.style',
                    'eyes', 'weapons', 'insignia',
                    'personality.temperament', 'personality.manner',
                ],
                evidence: [
                    { trait: 'hair.colour', quote: 'capelli bianchi come il ghiaccio', source: 'transcript' as const, session_id: '12' },
                ],
                confidence: 'HIGH',
                provider: 'gemini',
                model: 'gemini-3-flash-preview',
                isManual: true
            });
        }

        // Artifact: proves the fix is not NPC-only.
        artifactRepository.upsertArtifact(campaignId, 'Corona di Spine');
        const art = artifactRepository.findArtifactByName(campaignId, 'Corona di Spine');
        const artKey = art?.short_id;
        if (artKey) {
            entityProfileRepository.upsert({
                campaign_id: campaignId,
                entity_type: 'artifact',
                entity_key: artKey,
                appearance: { material: 'black iron', ornament: 'thorns' } as ObjectAppearance,
                personality: null,
                evidence: [],
                confidence: 'MEDIUM',
                provider: 'gemini',
                model: 'gemini-3-flash-preview',
                isManual: false
            });
        }
    });

    afterAll(() => {
        try { deleteCampaign(campaignId); } catch { /* the campaign may already be gone */ }
    });

    beforeEach(() => {
        mockGenerateJson.mockReset();
        mockRunAgent.mockReset();
        mockGenerateJson.mockResolvedValue({
            content: '', parsed: { queries: ['Astrid Foe aspetto'], wantsLastSessionRecap: false },
            provider: 'gemini', model: 'gemini-3-flash-preview',
            usage: { input: 10, output: 5, cached: 0 }, latencyMs: 1
        });
        mockRunAgent.mockResolvedValue({
            output: { answer: 'ok', grounded: true },
            transcript: [], turns: 1,
            usage: { input: 10, output: 5, inputChars: 0, outputChars: 0, cached: 0 }
        });
    });

    const systemPromptOfLastCall = (): string => mockRunAgent.mock.calls.at(-1)?.[0].systemPrompt as string;

    it('injects the NPC appearance profile into the agent systemPrompt', async () => {
        await askBard(campaignId, 'Mi descrivi fisicamente Astrid Foe?', []);
        const sys = systemPromptOfLastCall();
        expect(sys).toContain('[[RECORDED APPEARANCE PROFILES]]');
        expect(sys).toContain('white as ice');
        expect(sys).toContain('golden');
        expect(sys).toContain('rapier');
        // A hand-written dossier is flagged so the model weights it highest.
        expect(sys).toContain('(hand-written)');
    });

    it('injects the personality (manner) alongside the appearance', async () => {
        await askBard(campaignId, 'Mi descrivi fisicamente Astrid Foe?', []);
        const sys = systemPromptOfLastCall();
        expect(sys).toContain('cold detachment');
        expect(sys).toContain('rigid etiquette');
    });

    it('injects an artifact appearance profile too, not only NPCs', async () => {
        mockGenerateJson.mockResolvedValue({
            content: '', parsed: { queries: ['Corona di Spine aspetto'], wantsLastSessionRecap: false },
            provider: 'gemini', model: 'gemini-3-flash-preview',
            usage: { input: 10, output: 5, cached: 0 }, latencyMs: 1
        });
        await askBard(campaignId, "Com'è fatta la Corona di Spine?", []);
        const sys = systemPromptOfLastCall();
        expect(sys).toContain('[[RECORDED APPEARANCE PROFILES]]');
        expect(sys).toContain('Corona di Spine (artifact)');
        expect(sys).toContain('black iron');
    });

    it('does not inject a profile block when the named entity has no profile', async () => {
        mockGenerateJson.mockResolvedValue({
            content: '', parsed: { queries: ['chiara poggi'], wantsLastSessionRecap: false },
            provider: 'gemini', model: 'gemini-3-flash-preview',
            usage: { input: 10, output: 5, cached: 0 }, latencyMs: 1
        });
        await askBard(campaignId, 'Chi è Chiara Poggi?', []);
        const sys = systemPromptOfLastCall();
        expect(sys).not.toContain('[[RECORDED APPEARANCE PROFILES]]');
    });

    /**
     * The pre-injected block above is not the only path a model can take: in
     * production, `gemini-3.7-flash` called `get_npc_dossier` instead of reading
     * it and answered from the bare dossier (no appearance data), reintroducing
     * the exact bug the injection was meant to close. These tools must carry
     * the same grounded data, or a model that reaches for them anyway still
     * lands on nothing to describe from.
     */
    describe('the tools a model may reach for instead of the injected block', () => {
        it('get_npc_dossier carries the recorded appearance/personality', async () => {
            const tools = createBardoTools(campaignId);
            const dossier = tools.find(t => t.name === 'get_npc_dossier')!;
            const result: any = await dossier.run({ name: 'Astrid Foe' });

            expect(result.recorded_appearance).toContain('white as ice');
            expect(result.recorded_appearance).toContain('golden');
            expect(result.recorded_appearance).toContain('rapier');
            expect(result.recorded_personality).toContain('cold detachment');
            expect(result.recorded_appearance_hand_written).toBe(true);
        });

        it('find_entities carries it too, for npc and artifact', async () => {
            const tools = createBardoTools(campaignId);
            const find = tools.find(t => t.name === 'find_entities')!;

            const npcs: any[] = await find.run({ type: 'npc', query: 'Astrid' }) as any;
            const astrid = npcs.find(n => n.name === 'Astrid Foe');
            expect(astrid?.recorded_appearance).toContain('golden');

            const artifacts: any[] = await find.run({ type: 'artifact', query: 'Corona di Spine' }) as any;
            const crown = artifacts.find(a => a.name === 'Corona di Spine');
            expect(crown?.recorded_appearance).toContain('black iron');
        });

        it('does not add recorded_appearance fields when there is no profile', async () => {
            const tools = createBardoTools(campaignId);
            const dossier = tools.find(t => t.name === 'get_npc_dossier')!;
            seedNpc(campaignId, 'Nessuna Scheda', 'Un tizio qualunque.', undefined, 'ALIVE');

            const result: any = await dossier.run({ name: 'Nessuna Scheda' });

            expect(result.recorded_appearance).toBeUndefined();
            expect(result.recorded_personality).toBeUndefined();
        });
    });
});

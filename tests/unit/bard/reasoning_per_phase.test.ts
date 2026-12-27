/**
 * The thinking level, chosen per phase.
 *
 * On a local node it is the difference between a turn that costs 688 tokens and
 * one that costs 18.332 — measured on qwen36-moe, 2026-09-05 — and it is paid in
 * minutes of the table's own machine. It used to be reachable only through an
 * environment variable on the instance, which is the wrong owner: whose hardware
 * spends the minutes is exactly whose choice it should be.
 */

import { BadRequestException } from '@nestjs/common';
import { wipeDatabase } from '../../../src/db/maintenance';
import { campaignRepository } from '../../../src/db/repositories/CampaignRepository';
import { tenantAiSettingsRepository } from '../../../src/db/repositories/TenantAiSettingsRepository';
import { getAiContext, invalidateTenant } from '../../../src/bard/ai/resolver';
import { clearScopeCache } from '../../../src/bard/ai/scope';
import { AiSettingsService } from '../../../src/api/aiSettings/aiSettings.service';

const GUILD = 'gilda-reasoning';
let campaignId: number;

beforeEach(() => {
    wipeDatabase();
    clearScopeCache();
    invalidateTenant(GUILD);
    campaignId = campaignRepository.createCampaign(GUILD, 'Campagna');
});

it('carries the level a campaign chose into the phase it chose it for', () => {
    tenantAiSettingsRepository.put('campaign', String(campaignId), {
        phases: {
            analyst: {
                provider: 'ollama', model: 'qwen36-moe-q4kxl:latest', reasoningEffort: 'high',
                temperature: 0.5, contextTokens: 262144,
            },
            summary: { provider: 'ollama', model: 'qwen36-moe-q4kxl:latest' },
        },
    }, 'tester');
    invalidateTenant(GUILD);

    const ctx = getAiContext({ guildId: GUILD, campaignId });

    expect(ctx.phaseConfig('analyst').reasoningEffort).toBe('high');
    expect(ctx.phaseConfig('analyst').temperature).toBe(0.5);
    expect(ctx.phaseConfig('analyst').contextTokens).toBe(262144);
    // The same node, the same model, a different question: unset stays unset,
    // and the pipeline's own choice for that phase is what applies.
    expect(ctx.phaseConfig('summary').reasoningEffort).toBeUndefined();
});

describe('what the API accepts', () => {
    const service = new AiSettingsService();

    it('stores the local model controls and gives them back', () => {
        const saved = service.saveCampaignOverrides(GUILD, campaignId, [
            {
                phase: 'analyst', provider: 'ollama', model: 'qwen36-moe-q4kxl:latest',
                reasoning_effort: 'medium', temperature: 0.5, context_tokens: 262144,
            },
        ], 'tester');

        expect(saved).toEqual([{
            phase: 'analyst',
            provider: 'ollama',
            model: 'qwen36-moe-q4kxl:latest',
            reasoning_effort: 'medium',
            temperature: 0.5,
            context_tokens: 262144,
        }]);
    });

    it('refuses a level for a provider whose level is not the table\'s to set', () => {
        expect(() => service.saveCampaignOverrides(GUILD, campaignId, [
            { phase: 'analyst', provider: 'gemini', model: 'gemini-3.1-pro-preview', reasoning_effort: 'high' },
        ], 'tester')).toThrow(BadRequestException);
    });

    it('refuses a level nobody has ever defined', () => {
        expect(() => service.saveCampaignOverrides(GUILD, campaignId, [
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            { phase: 'analyst', provider: 'ollama', model: 'qwen', reasoning_effort: 'xhigh' as any },
        ], 'tester')).toThrow(BadRequestException);
    });

    it('refuses local controls for cloud models and context above 262k', () => {
        expect(() => service.saveCampaignOverrides(GUILD, campaignId, [
            { phase: 'analyst', provider: 'gemini', model: 'gemini-3.1-pro-preview', temperature: 0.5 },
        ], 'tester')).toThrow(BadRequestException);

        expect(() => service.saveCampaignOverrides(GUILD, campaignId, [
            { phase: 'analyst', provider: 'ollama', model: 'qwen', context_tokens: 262145 },
        ], 'tester')).toThrow(BadRequestException);

        expect(() => service.saveCampaignOverrides(GUILD, campaignId, [
            { phase: 'image', provider: 'ollama', model: 'flux', temperature: 0.5 },
        ], 'tester')).toThrow(BadRequestException);
    });
});

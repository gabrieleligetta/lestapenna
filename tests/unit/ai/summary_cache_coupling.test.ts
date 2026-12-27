/**
 * The Writer follows the Analyst's model only while the two can really share an explicit cache.
 *
 * Coupled without a cache, a table's choice of Writer is overruled for a discount that cannot
 * exist: Interactions has no `cached_content`, and Gemini 4 dropped explicit caching.
 */

import { wipeDatabase } from '../../../src/db/maintenance';
import { tenantAiSettingsRepository } from '../../../src/db/repositories/TenantAiSettingsRepository';
import { getAiContext, invalidateTenant, sharedCachePossible } from '../../../src/bard/ai/resolver';

const GUILD = 'guild-cache-coupling';
const scope = { guildId: GUILD };

function table(analyst: string, transport: 'chats' | 'interactions') {
    tenantAiSettingsRepository.put('guild', GUILD, {
        phases: {
            analyst: { provider: 'gemini', model: analyst },
            summary: { provider: 'gemini', model: 'gemini-3.8-flash' },
        },
        features: { agenticSummary: true, explicitCache: true, geminiTransport: transport },
    } as any);
    invalidateTenant(GUILD);
}

const writer = () => getAiContext(scope).phaseConfig('summary').model;

beforeEach(() => wipeDatabase());

describe('which model writes the summary', () => {
    it('is the Analyst\'s while the two share a cache', () => {
        table('gemini-3.1-pro-preview', 'chats');
        expect(sharedCachePossible(scope)).toBe(true);
        expect(writer()).toBe('gemini-3.1-pro-preview');
    });

    it('is the one the table chose when the Analyst\'s model has no explicit cache', () => {
        table('gemini-4-argon', 'chats');
        expect(sharedCachePossible(scope)).toBe(false);
        expect(writer()).toBe('gemini-3.8-flash');
    });

    it('is the one the table chose on Interactions', () => {
        table('gemini-3.1-pro-preview', 'interactions');
        expect(sharedCachePossible(scope)).toBe(false);
        expect(writer()).toBe('gemini-3.8-flash');
    });
});

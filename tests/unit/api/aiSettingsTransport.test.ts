/**
 * The two settings that decide which Gemini API a table speaks, and what it pays
 * for capacity.
 *
 * They travel the path `toolCalling` already travels — tenant settings, then
 * `ai.config.json`, then a default — and the interesting cases are the ones where
 * the two interact: a tier is stored whatever the transport is, and sent only when
 * the transport can carry it.
 */

import * as fs from 'fs';
import * as path from 'path';
import { wipeDatabase } from '../../../src/db/maintenance';
import { tenantAiSettingsRepository } from '../../../src/db/repositories/TenantAiSettingsRepository';
import {
    chosenServiceTier,
    geminiTransport,
    invalidateTenant,
    serviceTierFor,
} from '../../../src/bard/ai/resolver';

const GUILD = 'guild-transport';
const scope = { guildId: GUILD };

function choose(features: Record<string, unknown>) {
    tenantAiSettingsRepository.put('guild', GUILD, { features } as any);
    invalidateTenant(GUILD);
}

beforeEach(() => wipeDatabase());

describe('which Gemini API a table speaks', () => {
    it('is Interactions at the standard rate for an instance that ships the stock file', () => {
        const stock = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../ai.config.json'), 'utf8'));
        expect(stock.features).toMatchObject({ geminiTransport: 'interactions', serviceTier: 'standard' });
    });

    it('is the instance\'s default when it has chosen nothing', () => {
        // The suite\'s own configuration says chats.
        expect(geminiTransport(scope)).toBe('chats');
    });

    it('is the table\'s call, per campaign as much as per guild', () => {
        choose({ geminiTransport: 'interactions' });
        expect(geminiTransport(scope)).toBe('interactions');
    });
});

describe('what a table pays for capacity', () => {
    it('sends nothing on the chats transport, where the field is a 400', () => {
        // Not `standard`: normalising the absence into a value would make the
        // request carry a field that transport rejects outright.
        choose({ geminiTransport: 'chats', serviceTier: 'priority' });
        expect(serviceTierFor(scope)).toBeUndefined();
        // …while the page still has to show what was chosen.
        expect(chosenServiceTier(scope)).toBe('priority');
    });

    it('defaults to the standard rate once the transport can carry a tier', () => {
        // Not flex: it is best effort, and on 2026-11-25 it had no capacity at all.
        choose({ geminiTransport: 'interactions' });
        expect(serviceTierFor(scope)).toBe('standard');
    });

    it('sends the tier the table picked', () => {
        choose({ geminiTransport: 'interactions', serviceTier: 'priority' });
        expect(serviceTierFor(scope)).toBe('priority');
    });
});

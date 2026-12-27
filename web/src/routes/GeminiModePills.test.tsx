/**
 * The two pills: they say which Gemini interface is in use, and one click changes it.
 *
 * The endpoint behind them writes the whole pipeline, so the thing worth defending is that a
 * click changes the interface and leaves every other choice of the table where it was.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { GeminiModePills } from './GeminiModePills';
import { renderWithProviders } from '../test/renderWithProviders';
import type { CampaignAiSettings } from '../api/types';

const save = vi.fn().mockResolvedValue({});
vi.mock('../api/hooks', () => ({
    useCampaignFlowActions: () => ({ save, busy: false, error: null }),
}));

function render(over: Partial<CampaignAiSettings> = {}, readOnly = false) {
    const settings = {
        agentic_summary: true, tool_calling: 'code', explicit_cache: false,
        gemini_transport: 'chats', service_tier: 'priority', rag_sweep: false,
        gemini_transport_supported: true, ...over,
    } as CampaignAiSettings;
    return renderWithProviders(<GeminiModePills campaignId="1" settings={settings} readOnly={readOnly} />);
}

const pill = (name: string) => screen.getByRole('button', { name });

beforeEach(() => save.mockClear());

describe('GeminiModePills', () => {
    it('presses the one in use, and says what it means', () => {
        render({ gemini_transport: 'interactions' });
        expect(pill('Interactions')).toHaveAttribute('aria-pressed', 'true');
        expect(pill('Chats')).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByText(/Google stores the conversation/i)).toBeInTheDocument();
    });

    it('saves at once, changing nothing else', async () => {
        render();
        await userEvent.setup().click(pill('Interactions'));
        expect(save).toHaveBeenCalledWith(true, 'code', false, 'interactions', 'priority', false);
    });

    it('does not save the mode already in use', async () => {
        render();
        await userEvent.setup().click(pill('Chats'));
        expect(save).not.toHaveBeenCalled();
    });

    it('is shown but cannot be changed by a reader', () => {
        render({}, true);
        expect(pill('Chats')).toBeDisabled();
        expect(pill('Interactions')).toBeDisabled();
    });

    it('says why, rather than showing a live switch, when nothing runs on Gemini', () => {
        render({ gemini_transport_supported: false });
        expect(pill('Interactions')).toBeDisabled();
        expect(screen.getByText(/Nothing in this campaign runs on Gemini/i)).toBeInTheDocument();
    });
});

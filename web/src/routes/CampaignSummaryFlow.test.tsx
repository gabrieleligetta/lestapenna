/**
 * The two Gemini settings on the pipeline panel.
 *
 * Both are switches that mean nothing in some configurations, and this project's rule
 * for that is settled: disable them and write the reason beside them, rather than
 * leave a control that quietly does nothing. What is asserted here is that rule and
 * the shape of the save — a request that dropped a field would reset a table's choice
 * to an instance default nobody picked.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CampaignSummaryFlow } from './CampaignSummaryFlow';
import { renderWithProviders } from '../test/renderWithProviders';

const save = vi.fn().mockResolvedValue({});
vi.mock('../api/hooks', () => ({
    useCampaignFlowActions: () => ({ save, busy: false, error: null }),
}));

function render(over: Record<string, unknown> = {}) {
    return renderWithProviders(
        <CampaignSummaryFlow
            campaignId="1"
            agentic
            toolCalling="json"
            explicitCache
            explicitCacheSupported
            geminiTransport="chats"
            serviceTier="flex"
            geminiTransportSupported
            ragSweep
            readOnly={false}
            {...over as any}
        />,
    );
}

/** The radio for a tier, found by its visible label rather than by position. */
const tierRadio = (label: RegExp) => screen.getByRole('radio', { name: label });

beforeEach(() => save.mockClear());

describe('CampaignSummaryFlow, Gemini settings', () => {
    it('hides the speed on the interface that cannot carry it', () => {
        // Google rejects the field outright there, so showing it at all would be
        // offering a switch that does nothing.
        render();
        expect(screen.queryByRole('radio', { name: /half price/i })).not.toBeInTheDocument();
    });

    it('shows the speed on Interactions, and says why the cache is off', () => {
        render({ geminiTransport: 'interactions', explicitCacheSupported: false });
        expect(tierRadio(/half price/i)).toBeEnabled();
        expect(screen.getByText(/no context cache/i)).toBeInTheDocument();
    });

    it('leaves the mode to its own control, and never saves a stale one', async () => {
        const user = userEvent.setup();
        render({ geminiTransport: 'interactions' });
        expect(screen.queryByRole('radio', { name: /Interactions/i })).not.toBeInTheDocument();
        await user.click(tierRadio(/1\.8x the price/i));
        await user.click(screen.getByRole('button', { name: /save/i }));

        expect(save).toHaveBeenCalledWith(true, 'json', true, 'interactions', 'priority', true);
    });

    it('offers the memory sweep whatever the provider is', () => {
        // Unlike the two above it depends on no provider and on no flow: it is only about
        // whether the table wants its memory kept in step for the price of an embedding.
        render({ geminiTransportSupported: false, explicitCacheSupported: false, agentic: false });
        expect(screen.getByRole('checkbox', { name: /write the cards it owes/i })).toBeEnabled();
    });

    it('carries the sweep decision in the save, so it is not reset to the default', async () => {
        const user = userEvent.setup();
        render();
        await user.click(screen.getByRole('checkbox', { name: /write the cards it owes/i }));
        await user.click(screen.getByRole('button', { name: /save/i }));

        // Switching it off is an assumption of responsibility for a memory going stale, so
        // it has to reach the server rather than be dropped from the request.
        expect(save).toHaveBeenCalledWith(true, 'json', true, 'chats', 'flex', false);
    });
});

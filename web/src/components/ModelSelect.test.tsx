import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ModelSelect } from './ModelSelect';
import { renderWithProviders } from '../test/renderWithProviders';
import type { AiModelOption } from '../api/types';

function option(overrides: Partial<AiModelOption> & { id: string }): AiModelOption {
    return {
        label: null,
        recommended: false,
        input_per_million: null,
        output_per_million: null,
        per_minute_usd: null,
        per_image_usd: null,
        context_tokens: null,
        runs_on_your_hardware: false,
        included_in_subscription: false,
        size_on_disk_mb: null,
        ...overrides,
    };
}

const OPTIONS: AiModelOption[] = [
    option({
        id: 'gpt-5.6-terra', label: 'Equilibrato', recommended: true,
        input_per_million: 2.5, output_per_million: 15, context_tokens: 1_050_000,
    }),
    option({ id: 'gpt-5.4-nano', input_per_million: 0.2, output_per_million: 1.25 }),
    option({ id: 'un-modello-senza-listino' }),
];

describe('ModelSelect', () => {
    it('shows the price next to each model, where the choice is made', async () => {
        renderWithProviders(<ModelSelect value="gpt-5.6-terra" options={OPTIONS} onChange={() => {}} />);

        // The whole point of the figure being here rather than only on an
        // invoice: one option visibly costs a fraction of the other.
        expect(await screen.findByRole('option', { name: /2\.5 in \/ \$15 out per 1M tokens/ }))
            .toBeInTheDocument();
        expect(screen.getByRole('option', { name: /0\.2 in \/ \$1\.25 out per 1M tokens/ }))
            .toBeInTheDocument();
    });

    it('says a rate is unknown instead of leaving it blank or calling it free', async () => {
        renderWithProviders(<ModelSelect value="gpt-5.4-nano" options={OPTIONS} onChange={() => {}} />);

        expect(await screen.findByRole('option', { name: /un-modello-senza-listino · price unknown/ }))
            .toBeInTheDocument();
    });

    it('separates what we suggest from the rest', async () => {
        renderWithProviders(<ModelSelect value="gpt-5.4-nano" options={OPTIONS} onChange={() => {}} />);

        const select = await screen.findByRole('combobox');
        const groups = Array.from(select.querySelectorAll('optgroup')).map((g) => g.label);
        expect(groups).toContain('Recommended');
        expect(groups).toContain('Other models');
    });

    it('keeps a hand-typed model instead of resetting it, and flags it', async () => {
        renderWithProviders(
            <ModelSelect value="modello-scritto-a-mano" options={OPTIONS} onChange={() => {}} />,
        );

        // The catalogue is curated, not exhaustive: a model it does not carry
        // may be perfectly valid, or withdrawn. Saying we cannot tell beats
        // dropping it silently.
        expect(await screen.findByDisplayValue('modello-scritto-a-mano')).toBeInTheDocument();
        expect(screen.getByText('no longer listed')).toBeInTheDocument();
    });

    it('lets someone type a model the catalogue does not carry', async () => {
        const user = userEvent.setup();

        // Controlled, like every real call site: the previous version of this
        // test held `value` fixed and asserted only `onChange('')`, which is
        // why it stayed green while the option did nothing at all — clearing
        // the value is indistinguishable from "no choice", so the select
        // snapped back and no field ever appeared.
        function Controlled() {
            const [model, setModel] = useState('gpt-5.4-nano');
            return <ModelSelect value={model} options={OPTIONS} onChange={setModel} />;
        }
        renderWithProviders(<Controlled />);

        await user.selectOptions(await screen.findByRole('combobox'), '__custom');
        await user.type(await screen.findByRole('textbox', { name: 'Another model…' }), 'gpt-6-mini');

        expect(await screen.findByDisplayValue('gpt-6-mini')).toBeInTheDocument();
    });

    it('does not offer to type one when the list came off the table\'s own machine', async () => {
        renderWithProviders(
            <ModelSelect value="gpt-5.4-nano" options={OPTIONS} onChange={() => {}} allowCustom={false} />,
        );

        // That list is the machine's own inventory: a name typed here could
        // only ever be one that is not installed on it.
        expect(await screen.findByRole('combobox')).toBeInTheDocument();
        expect(screen.queryByRole('option', { name: 'Another model…' })).not.toBeInTheDocument();
    });

    it('offers "no choice" only when the caller allows it', async () => {
        const { unmount } = renderWithProviders(
            <ModelSelect value="" options={OPTIONS} onChange={() => {}} allowEmpty emptyLabel="Same as the server" />,
        );
        expect(await screen.findByRole('option', { name: 'Same as the server' })).toBeInTheDocument();
        unmount();

        renderWithProviders(<ModelSelect value="gpt-5.4-nano" options={OPTIONS} onChange={() => {}} />);
        expect(screen.queryByRole('option', { name: 'Same as the server' })).not.toBeInTheDocument();
    });

    it('words the table\'s own hardware as a different kind of cost, not as zero', async () => {
        renderWithProviders(
            <ModelSelect
                value="qwen3:8b"
                options={[option({ id: 'qwen3:8b', runs_on_your_hardware: true })]}
                onChange={() => {}}
            />,
        );

        expect(await screen.findByRole('option', { name: /qwen3:8b · on your hardware/ }))
            .toBeInTheDocument();
    });

    it('names a flat cloud plan instead of calling its token price unknown', async () => {
        renderWithProviders(
            <ModelSelect
                value="glm-5.2:cloud"
                options={[option({ id: 'glm-5.2:cloud', included_in_subscription: true })]}
                onChange={() => {}}
            />,
        );

        expect(await screen.findByRole('option', { name: /included in your plan/i })).toBeInTheDocument();
        expect(screen.queryByRole('option', { name: /price unknown/i })).not.toBeInTheDocument();
    });

    it('puts what a local model weighs next to it', async () => {
        renderWithProviders(
            <ModelSelect
                value="large-v3"
                options={[option({ id: 'large-v3', runs_on_your_hardware: true, size_on_disk_mb: 1638 })]}
                onChange={() => {}}
            />,
        );

        expect(await screen.findByRole('option', { name: /large-v3 · on your hardware · 1\.6 GB/ }))
            .toBeInTheDocument();
    });

    it('marks a model that cannot fit, and only when the weights alone settle it', async () => {
        const options = [
            option({ id: 'small', runs_on_your_hardware: true, size_on_disk_mb: 6_000 }),
            option({ id: 'huge', runs_on_your_hardware: true, size_on_disk_mb: 20_000 }),
        ];
        renderWithProviders(
            <ModelSelect value="small" options={options} onChange={() => {}} vramFreeMb={15_600} />,
        );

        expect(await screen.findByRole('option', { name: /huge .*larger than the free memory/ }))
            .toBeInTheDocument();
        // The other direction is deliberately not claimed: weights that fit can
        // still fail on the KV cache, so nothing here says «this one works».
        expect(screen.getByRole('option', { name: /^small/ }).textContent)
            .not.toMatch(/larger than the free memory/);
    });

    it('marks nothing when the machine never said how much memory it has', async () => {
        renderWithProviders(
            <ModelSelect
                value="huge"
                options={[option({ id: 'huge', runs_on_your_hardware: true, size_on_disk_mb: 20_000 })]}
                onChange={() => {}}
                vramFreeMb={null}
            />,
        );

        expect(await screen.findByRole('option', { name: /20 GB/ })).toBeInTheDocument();
        expect(screen.queryByRole('option', { name: /larger than the free memory/ }))
            .not.toBeInTheDocument();
    });
});

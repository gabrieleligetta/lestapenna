import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { InfoTooltip } from './InfoTooltip';

describe('InfoTooltip', () => {
    it('renders outside scrolling containers and closes with Escape', async () => {
        const user = userEvent.setup();
        render(
            <div className="table-scroll">
                <InfoTooltip label="Explain model">A concise explanation.</InfoTooltip>
            </div>,
        );

        await user.click(screen.getByRole('button', { name: 'Explain model' }));
        const tooltip = screen.getByRole('tooltip');
        expect(tooltip.parentElement).toBe(document.body);

        await user.keyboard('{Escape}');
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    });
});

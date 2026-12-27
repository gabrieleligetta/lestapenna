import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '../test/renderWithProviders';
import { ErrorState } from './StateViews';

describe('ErrorState', () => {
    it('offers a localized retry for recoverable query failures', async () => {
        const retry = vi.fn();
        const user = userEvent.setup();
        renderWithProviders(<ErrorState error={new Error('offline')} onRetry={retry} />);

        await user.click(screen.getByRole('button', { name: 'Retry' }));
        expect(retry).toHaveBeenCalledOnce();
    });
});

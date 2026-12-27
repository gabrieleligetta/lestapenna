import { expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { NotFoundPage } from './NotFoundPage';
import { renderWithProviders } from '../test/renderWithProviders';

it('keeps the campaign as a recovery path for an unknown campaign URL', () => {
    renderWithProviders(<NotFoundPage />, {
        route: '/guilds/g1/campaigns/2/unknown-page',
        path: '/guilds/:guildId/campaigns/:campaignId/unknown-page',
    });

    expect(screen.getByRole('heading', { name: 'Not found.' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Overview' })).toHaveAttribute(
        'href', '/guilds/g1/campaigns/2',
    );
    expect(screen.getByRole('link', { name: 'Servers' })).toHaveAttribute('href', '/guilds');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

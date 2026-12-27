import { describe, it, expect } from 'vitest';
import { screen } from '@testing-library/react';
import { WorldTimeline } from './WorldTimeline';
import { renderWithProviders } from '../test/renderWithProviders';
import type { EntityRow } from '../api/types';

/**
 * A list of years is not a chronology until something says which of them is now.
 *
 * The party's present is not an event and is not stored as one — it lives on the
 * campaign — so it is drawn where it falls, and where it falls is worked out from
 * the years on screen rather than from the sort: this list can be ordered by
 * anything, and a mark planted in the wrong place is worse than no mark.
 */
function event(year: number | null, description: string): EntityRow {
    return { short_id: description, year, description, event_type: 'GENERIC' } as unknown as EntityRow;
}

function render(items: EntityRow[], currentYear: number | null) {
    // `renderWithProviders` brings its own router: a second one throws.
    renderWithProviders(<WorldTimeline items={items} base="/b" currentYear={currentYear} />);
}

describe('the present, drawn among the events', () => {
    // This list arrives newest-first and has no sort of its own: the API reverses
    // the ledger for the page. So the present sits above everything it has passed.
    it('goes above the events it has already passed', () => {
        render([event(500, 'la caduta'), event(1, 'la presa')], 473);

        const entries = screen.getAllByRole('listitem');
        expect(entries).toHaveLength(3);
        expect(entries[1]).toHaveTextContent(/adesso|now/i);
        expect(entries[1]).toHaveTextContent('473');
    });

    it('goes first when everything written down is already behind', () => {
        // The case that used to come out upside down: with a single event there
        // was no second year to work the direction out from.
        render([event(1, 'la presa')], 473);

        const entries = screen.getAllByRole('listitem');
        expect(entries[0]).toHaveTextContent(/adesso|now/i);
    });

    it('goes above the events of its own year: they have already happened', () => {
        render([event(473, 'la carestia'), event(0, 'la quarta era')], 473);

        const entries = screen.getAllByRole('listitem');
        expect(entries[0]).toHaveTextContent(/adesso|now/i);
    });

    it('goes last when everything written down is still to come', () => {
        render([event(500, 'la caduta'), event(480, 'la peste')], 12);

        const entries = screen.getAllByRole('listitem');
        expect(entries[entries.length - 1]).toHaveTextContent(/adesso|now/i);
    });

    it('draws nothing when the campaign has no year', () => {
        render([event(1, 'la presa')], null);

        expect(screen.getAllByRole('listitem')).toHaveLength(1);
    });
});

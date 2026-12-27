import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EntityLooks } from './EntityLooks';
import { renderWithProviders } from '../test/renderWithProviders';
import { HttpResponse, http, server } from '../test/server';

const MENTIONS = [
    { kind: 'npc', key: 'astr1', name: 'Astrid Foe', token: 'Astrid_Foe', has_image: true, has_dossier: true },
    {
        kind: 'look',
        key: 'look-1',
        name: 'Astrid Foe — in pyjamas',
        token: 'Astrid_Foe_in_pyjamas',
        has_image: true,
        has_dossier: true,
    },
];

const PRESETS = [
    {
        id: 'look-1',
        name: 'in pyjamas',
        entity_type: 'npc',
        entity_key: 'astr1',
        entries: [
            { id: 'reference:a', roles: ['face'], instruction: null, priority: 1 },
            { id: 'reference:b', roles: ['clothing'], instruction: 'striped', priority: 2 },
        ],
        created_at: Date.now(),
    },
    {
        id: 'look-2',
        name: 'in armour',
        entity_type: 'npc',
        entity_key: 'someone-else',
        entries: [{ id: 'reference:c', roles: ['armor_equipment'], instruction: null, priority: 1 }],
        created_at: Date.now(),
    },
];

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

beforeEach(() => {
    server.use(
        http.get('/api/v1/campaigns/1/reference-presets', () => HttpResponse.json(PRESETS)),
        http.get('/api/v1/campaigns/1/mentions', () => HttpResponse.json(MENTIONS)),
    );
});

function render() {
    return renderWithProviders(
        <EntityLooks campaignId="1" entityType="npc" entityId="astr1" subjectName="Astrid Foe" />,
    );
}

/**
 * The looks of one subject, on that subject's sheet.
 *
 * A look is a selection of *this* subject's pictures, so the two things worth
 * checking are that it shows only the ones that belong here — a campaign-wide
 * pile was exactly what made them unusable — and that it says what each one will
 * answer to in a description.
 */
describe('EntityLooks', () => {
    it('shows this subject\'s looks and nobody else\'s', async () => {
        render();

        expect(await screen.findByText('in pyjamas')).toBeInTheDocument();
        expect(screen.queryByText('in armour')).not.toBeInTheDocument();
    });

    it('shows what a look answers to in a description, and the note it carries', async () => {
        render();

        const row = (await screen.findByText('in pyjamas')).closest('li')!;
        expect(within(row).getByText('@Astrid_Foe_in_pyjamas')).toBeInTheDocument();
        expect(within(row).getByText('striped')).toBeInTheDocument();
        // What a picture is *for* is no longer a form somebody fills in: a
        // picture of a subject is that subject, and the tags stay internal.
        expect(within(row).queryByText(/face/i)).not.toBeInTheDocument();
    });

    it('asks before deleting, because descriptions name it', async () => {
        const user = userEvent.setup();
        render();

        await user.click(await screen.findByRole('button', { name: /Remove in pyjamas/i }));
        expect(await screen.findByText(/stop resolving/)).toBeInTheDocument();
    });

    it('opens the editor already knowing whose look this is', async () => {
        const user = userEvent.setup();
        server.use(
            http.get('/api/v1/campaigns/1/npc/astr1/image/generate/references', () => HttpResponse.json([])),
        );
        render();

        await user.click(await screen.findByRole('button', { name: /New look/i }));

        expect(await screen.findByRole('dialog', { name: /New look — Astrid Foe/ })).toBeInTheDocument();
        // Nothing is saveable without a picture: a look with no pictures is a
        // name that changes nothing.
        expect(screen.getByRole('button', { name: /Save this selection/i })).toBeDisabled();
    });

    /**
     * A variant is one picture.
     *
     * Several pictures under one name were several designs for one subject, and
     * the model averaged them. Choosing a second one now replaces the first, and
     * the only thing left to write is a note in plain words.
     */
    it('holds one picture, and choosing another replaces it', async () => {
        const user = userEvent.setup();
        server.use(
            http.get('/api/v1/campaigns/1/npc/astr1/image/generate/references', () => HttpResponse.json([
                { id: 'media:1', scope: 'entity', imageUrl: '/a.webp', label: 'Her portrait', roles: ['subject_identity'], instruction: null, auto_selected: false },
                { id: 'media:2', scope: 'entity', imageUrl: '/b.webp', label: 'Her armour', roles: ['clothing'], instruction: null, auto_selected: false },
            ])),
        );
        render();

        await user.click(await screen.findByRole('button', { name: /New look/i }));
        const dialog = await screen.findByRole('dialog', { name: /New look — Astrid Foe/ });

        // Nothing chosen: there is nothing to say a note about.
        expect(within(dialog).queryByLabelText(/Specific instruction/i)).not.toBeInTheDocument();

        const portrait = within(dialog).getByRole('button', { name: /Her portrait/i });
        const armour = within(dialog).getByRole('button', { name: /Her armour/i });

        await user.click(portrait);
        expect(within(dialog).getByLabelText(/Specific instruction/i)).toBeInTheDocument();

        await user.click(armour);
        expect(armour).toHaveAttribute('aria-pressed', 'true');
        expect(portrait).toHaveAttribute('aria-pressed', 'false');
        // No tags, no priority, no arrows: a name, a picture and a note.
        expect(within(dialog).queryByRole('combobox')).not.toBeInTheDocument();
    });
});

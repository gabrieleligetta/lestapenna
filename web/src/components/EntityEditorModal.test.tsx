import { useState } from 'react';
import { act, fireEvent, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '../test/renderWithProviders';
import { EntityEditorModal } from './EntityEditorModal';

// Stable identities, as the real hook gives: `setError` is a dependency of the form's effect.
const mutations = vi.hoisted(() => ({
    createEntity: () => undefined, updateEntity: null as unknown, busy: false, error: null, setError: () => undefined,
}));
const updateEntity = vi.fn(async (..._args: unknown[]) => ({}));
mutations.updateEntity = updateEntity;
vi.mock('../api/hooks', async (original) => ({
    ...(await original<object>()),
    useCampaignSessions: () => ({ data: { items: [] } }),
    useEntityMutations: () => mutations,
}));

type Row = Record<string, unknown>;
const item: Row = {
    short_id: 'evj8a', item_name: 'Equus Argenteus', quantity: 1, category: 'OTHER',
    description: 'Scultura', notes: null, session_id: null, description_is_manual: false,
};
let showRow: (row: Row) => void = () => undefined;

function Editor() {
    const [row, setRow] = useState(item);
    showRow = setRow;
    return <EntityEditorModal open onClose={() => undefined} campaignId="2" entityType="inventory" entityLabel="Item" row={row as never} />;
}

const nameField = () => document.querySelector('form.entity-editor input[type="text"]') as HTMLInputElement;

async function typeName() {
    renderWithProviders(<Editor />);
    await waitFor(() => expect(nameField().value).toBe('Equus Argenteus'));
    fireEvent.change(nameField(), { target: { value: "Cavallo d'Argento" } });
}

describe('EntityEditorModal', () => {
    it('keeps what is being typed when a newer copy of the row arrives', async () => {
        await typeName();
        act(() => showRow({ ...item, last_updated: 2 }));
        expect(nameField().value).toBe("Cavallo d'Argento");

        updateEntity.mockClear();
        fireEvent.submit(document.querySelector('form.entity-editor')!);
        await waitFor(() => expect(updateEntity).toHaveBeenCalled());
        expect(updateEntity.mock.calls[0][1]).toMatchObject({ item_name: "Cavallo d'Argento" });
    });

    it('starts over for another entity', async () => {
        await typeName();
        act(() => showRow({ ...item, short_id: 'other', item_name: 'Lanterna' }));
        await waitFor(() => expect(nameField().value).toBe('Lanterna'));
    });
});

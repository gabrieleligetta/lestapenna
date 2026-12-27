import { useState } from 'react';
import { afterEach, expect, it } from 'vitest';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CharacterForm } from './CharacterForm';
import { renderWithProviders } from '../test/renderWithProviders';

const DRAFT = 'lp_character_draft_test';

afterEach(() => sessionStorage.removeItem(DRAFT));

it('keeps an unfinished character biography across a refresh', async () => {
    const user = userEvent.setup();
    const form = <CharacterForm
        busy={false}
        submitLabel="Create"
        onSubmit={() => {}}
        draftKey={DRAFT}
        ownershipHint="Keep this text yours"
    />;
    const first = renderWithProviders(form);
    await user.type(screen.getByRole('textbox', { name: 'Character name' }), 'Sephirot');
    await user.type(screen.getByRole('textbox', { name: 'Biography' }), 'A story from the table');
    await user.click(screen.getByRole('checkbox', { name: /this description is mine/i }));
    first.unmount();

    renderWithProviders(form);
    expect(screen.getByRole('textbox', { name: 'Character name' })).toHaveValue('Sephirot');
    expect(screen.getByRole('textbox', { name: 'Biography' })).toHaveValue('A story from the table');
    expect(screen.getByRole('checkbox', { name: /this description is mine/i })).toBeChecked();
});

it('keeps what is being typed when a newer copy of the sheet arrives', async () => {
    const user = userEvent.setup();
    let showSheet: (sheet: { character_name: string }) => void = () => undefined;
    function Editor() {
        const [sheet, setSheet] = useState({ character_name: 'Kaelen' });
        showSheet = setSheet;
        return <CharacterForm initial={sheet} busy={false} submitLabel="Save" onSubmit={() => {}} />;
    }
    renderWithProviders(<Editor />);

    await user.type(screen.getByRole('textbox', { name: 'Character name' }), ' il Verde');
    act(() => showSheet({ character_name: 'Kaelen' }));

    expect(screen.getByRole('textbox', { name: 'Character name' })).toHaveValue('Kaelen il Verde');
});

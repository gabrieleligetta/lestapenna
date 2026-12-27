import { useState } from 'react';
import { describe, it, expect } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MentionTextarea } from './MentionTextarea';
import { renderWithProviders } from '../test/renderWithProviders';
import type { PromptMention } from '../api/types';

const OPTIONS = [
    { kind: 'npc' as const, key: 'yadnp', name: 'Tabita', token: 'Tabita', has_image: true, has_dossier: true },
    { kind: 'artifact' as const, key: 'u8nuz', name: 'Kishot', token: 'Kishot', has_image: true, has_dossier: true },
];

/** The component is controlled, and the bug lives in that gap. */
function Harness({ initial = '' }: { initial?: string }) {
    const [value, setValue] = useState(initial);
    const [mentions, setMentions] = useState<PromptMention[]>([]);
    return (
        <>
            <MentionTextarea
                value={value}
                onChange={setValue}
                mentions={mentions}
                onMentionsChange={setMentions}
                options={OPTIONS}
            />
            <output>{mentions.map((mention) => mention.display).join(',')}</output>
        </>
    );
}

describe('MentionTextarea', () => {
    it('replaces the whole typed word, not the part before a lagging caret', async () => {
        const user = userEvent.setup();
        renderWithProviders(<Harness />);
        const field = screen.getByRole('textbox') as HTMLTextAreaElement;

        await user.type(field, '@Tabita');
        // The caret the DOM reports can lag the value React has painted. That
        // is what left «@Tabita ta» in a prompt on production.
        field.setSelectionRange(5, 5);
        await user.click(screen.getByRole('option', { name: /Tabita/ }));

        expect(field.value).toBe('@Tabita ');
    });

    it('recognises the names a pasted prompt already contains', async () => {
        const user = userEvent.setup();
        renderWithProviders(<Harness />);
        const field = screen.getByRole('textbox') as HTMLTextAreaElement;

        // A prompt pasted back from a chat used to arrive with no references at
        // all — no portraits attached, no cast — and nothing said so.
        await user.click(field);
        await user.paste('@Tabita porge @Kishot al bambino');

        expect(screen.getByRole('status')).toHaveTextContent('Tabita,Kishot');
    });

    it('reads a name only whole, and prefers the longest', async () => {
        const user = userEvent.setup();
        renderWithProviders(<Harness />);
        const field = screen.getByRole('textbox') as HTMLTextAreaElement;

        // «@Remigio» is not «@Remi»: binding a prefix attaches one record's
        // portrait to another record's name, in a request that is paid for.
        await user.click(field);
        await user.paste('@Tabitastan e @Kishottino');

        expect(screen.getByRole('status').textContent).toBe('');
    });

    it('leaves the word the name was typed against alone', async () => {
        const user = userEvent.setup();
        renderWithProviders(<Harness initial="porge con entrambe le mani" />);
        const field = screen.getByRole('textbox') as HTMLTextAreaElement;

        // The `@` goes in hard against «con» — what the insert button does when
        // the caret sits before an existing word. Reading the word out of the
        // text swallowed it, and the prompt was bought a verb short.
        await user.type(field, '@', { initialSelectionStart: 6, initialSelectionEnd: 6 });
        await user.click(screen.getByRole('option', { name: /Tabita/ }));

        expect(field.value).toBe('porge @Tabita con entrambe le mani');
    });

    it('keeps what follows the word it replaces', async () => {
        const user = userEvent.setup();
        renderWithProviders(<Harness initial=" dona Kishot" />);
        const field = screen.getByRole('textbox') as HTMLTextAreaElement;

        await user.type(field, '@Tab', { initialSelectionStart: 0, initialSelectionEnd: 0 });
        await user.click(screen.getByRole('option', { name: /Tabita/ }));

        expect(field.value).toBe('@Tabita  dona Kishot');
    });
});

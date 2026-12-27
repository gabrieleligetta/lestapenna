import { useEffect, useState, type FormEvent } from 'react';
import type { CharacterSheetPatch } from '../api/types';
import { useT } from '../i18n';
import { DescriptionOwnershipControl } from './DescriptionOwnership';
import { FormFeedback } from './FormFeedback';

export interface CharacterFormValue {
    character_name?: string | null;
    race?: string | null;
    class?: string | null;
    description?: string | null;
    description_is_manual?: boolean;
}

function savedDraft(key?: string): CharacterFormValue | null {
    if (!key) return null;
    try {
        const value = JSON.parse(sessionStorage.getItem(key) ?? 'null') as CharacterFormValue | null;
        if (!value || typeof value.character_name !== 'string') return null;
        return {
            character_name: value.character_name,
            race: typeof value.race === 'string' ? value.race : '',
            class: typeof value.class === 'string' ? value.class : '',
            description: typeof value.description === 'string' ? value.description : '',
            description_is_manual: value.description_is_manual === true,
        };
    } catch {
        return null;
    }
}

/** The one editor shared by setup, creation and the character sheet. */
export function CharacterForm({
    initial,
    busy,
    error,
    submitLabel,
    onSubmit,
    onCancel,
    title,
    draftKey,
    ownershipHint,
}: {
    initial?: CharacterFormValue;
    busy: boolean;
    error?: string | null;
    submitLabel: string;
    onSubmit: (value: Partial<CharacterSheetPatch>) => Promise<void> | void;
    onCancel?: () => void;
    /** Inside the form, as `EntityEditorModal` does, so the form's own gap spaces it. */
    title?: string;
    /** Refresh-safe draft for the new-character page only. */
    draftKey?: string;
    ownershipHint?: string;
}) {
    const t = useT();
    const [draft] = useState(() => savedDraft(draftKey));
    const [name, setName] = useState(draft?.character_name ?? initial?.character_name ?? '');
    const [race, setRace] = useState(draft?.race ?? initial?.race ?? '');
    const [characterClass, setCharacterClass] = useState(draft?.class ?? initial?.class ?? '');
    const [description, setDescription] = useState(draft?.description ?? initial?.description ?? '');
    const [manual, setManual] = useState(draft?.description_is_manual ?? initial?.description_is_manual ?? false);

    useEffect(() => {
        if (!draftKey) return;
        sessionStorage.setItem(draftKey, JSON.stringify({
            character_name: name,
            race,
            class: characterClass,
            description,
            description_is_manual: manual,
        }));
    }, [draftKey, name, race, characterClass, description, manual]);

    function submit(event: FormEvent) {
        event.preventDefault();
        if (!name.trim() || busy) return;
        void onSubmit({
            character_name: name.trim(),
            race: race.trim(),
            class: characterClass.trim(),
            description: description.trim(),
            description_is_manual: manual,
        });
    }

    return (
        <form className="settings-form" onSubmit={submit}>
            {title && <h2>{title}</h2>}
            <label>
                <span>{t.characterSheet.name}</span>
                <input value={name} maxLength={80} required disabled={busy}
                    onChange={(event) => setName(event.currentTarget.value)} />
            </label>
            <div className="entity-editor__pair">
                <label>
                    <span>{t.characterSheet.race}</span>
                    <input value={race} maxLength={80} disabled={busy}
                        onChange={(event) => setRace(event.currentTarget.value)} />
                </label>
                <label>
                    <span>{t.characterSheet.class}</span>
                    <input value={characterClass} maxLength={80} disabled={busy}
                        onChange={(event) => setCharacterClass(event.currentTarget.value)} />
                </label>
            </div>
            <div className="entity-editor__prose">
                <label>
                    <span>{t.characterSheet.biography}</span>
                    <textarea value={description} maxLength={4000} rows={6} disabled={busy}
                        onChange={(event) => setDescription(event.currentTarget.value)} />
                </label>
                <DescriptionOwnershipControl
                    checked={manual}
                    disabled={busy}
                    showCost
                    onChange={setManual}
                />
                {ownershipHint && <p className="settings-hint ownership-context">{ownershipHint}</p>}
            </div>
            <FormFeedback error={error ?? null} />
            <div className="modal-actions">
                {onCancel && <button type="button" onClick={onCancel} disabled={busy}>{t.crud.cancel}</button>}
                <button type="submit" className="primary" disabled={busy || !name.trim()}>
                    {busy ? t.crud.saving : submitLabel}
                </button>
            </div>
        </form>
    );
}

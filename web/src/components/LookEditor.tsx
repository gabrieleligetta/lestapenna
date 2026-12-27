import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '../api/client';
import { actionErrorMessage } from '../api/errors';
import { useGenerationReferences } from '../api/hooks';
import {
    type MediaEntityType,
    type ReferenceCandidate,
    type ReferenceDirective,
    type ReferencePreset,
} from '../api/types';
import { useT } from '../i18n';
import { FormFeedback } from './FormFeedback';
import { Icon } from './icons';
import { Modal } from './Modal';

/**
 * Making or correcting a look, away from any one generation.
 *
 * It is the same three questions the picture panel asks — which pictures, what
 * each is for, and in what order — with a name on top. What it is *not* is a
 * generation: nothing here spends anything, which is the whole reason it can sit
 * outside a paid action.
 *
 * The subject is not asked for: this is opened from a sheet, and a look is
 * always a look *of* whatever sheet it was opened from. The pictures to pick
 * from are that subject's own, plus whatever is uploaded here.
 */
export function LookEditor({
    campaignId,
    subject,
    open,
    editing,
    initialEntries,
    onClose,
    onSaved,
}: {
    campaignId: string;
    /** Whose look this is. Fixed by the sheet the editor was opened from. */
    subject: { entityType: MediaEntityType; entityKey: string; name?: string };
    open: boolean;
    /** The look being corrected; absent when making a new one. */
    editing?: ReferencePreset | null;
    /**
     * A selection already composed elsewhere, to open on instead of a blank one.
     *
     * This is how the picture panel saves what somebody just tagged there:
     * without it the only way to keep that work was to build the same selection
     * a second time, in here, from memory.
     */
    initialEntries?: ReferenceDirective[];
    onClose: () => void;
    onSaved: (message: string) => void;
}) {
    const t = useT();
    const queryClient = useQueryClient();

    const [name, setName] = useState('');
    const [chosen, setChosen] = useState<ReferenceDirective[]>([]);
    const [note, setNote] = useState('');
    const [oneTime, setOneTime] = useState<ReferenceCandidate[]>([]);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const { data: subjectCandidates } = useGenerationReferences(
        campaignId,
        subject.entityType,
        subject.entityKey,
    );
    const candidates = [...(subjectCandidates ?? []), ...oneTime];

    // Reopening on a saved look offers to correct it, not to start blank; and a
    // selection handed in from the picture panel is already the work, so it is
    // not thrown away either.
    useEffect(() => {
        if (!open) return;
        setName(editing?.name ?? '');
        const initial = (editing?.entries ?? initialEntries ?? []).slice(0, 1);
        setChosen(initial);
        setNote(initial[0]?.instruction ?? '');
        setOneTime([]);
        setError(null);
    }, [open, editing, initialEntries]);

    function toggle(candidate: ReferenceCandidate) {
        setError(null);
        setChosen((current) => {
            if (current.some((entry) => entry.id === candidate.id)) {
                setNote('');
                return [];
            }
            setNote(candidate.instruction ?? '');
            return [{
                id: candidate.id,
                roles: candidate.roles,
                instruction: candidate.instruction,
                priority: 1,
            }];
        });
    }

    async function upload(file: File) {
        setError(null);
        try {
            const body = new FormData();
            body.append('file', file);
            const held = await apiFetch<ReferenceCandidate>(
                `/campaigns/${campaignId}/references/one-time`,
                { method: 'POST', body },
            );
            setOneTime((current) => [...current, held]);
            toggle(held);
        } catch (reason) {
            setError(actionErrorMessage(reason, t));
        }
    }

    async function save() {
        setBusy(true);
        setError(null);
        try {
            await apiFetch(`/campaigns/${campaignId}/reference-presets`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    name: name.trim(),
                    entity_type: subject.entityType,
                    entity_key: subject.entityKey,
                    entries: chosen.map((entry) => ({
                        ...entry,
                        instruction: note.trim() || null,
                        priority: 1,
                    })),
                }),
            });
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'reference-presets'] }),
                // Mentionable at once, or saving reads as «done, now reload».
                queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'mentions'] }),
            ]);
            onSaved(t.references.presetSaved);
            onClose();
        } catch (reason) {
            setError(actionErrorMessage(reason, t));
        } finally {
            setBusy(false);
        }
    }

    const ready = name.trim() !== '' && chosen.length === 1;
    const nameOf = (candidate: ReferenceCandidate) =>
        candidate.label ?? t.media.referenceScopes[candidate.scope];

    return (
        <Modal
            open={open}
            onClose={onClose}
            title={`${editing ? t.looks.editTitle : t.looks.newTitle}${subject.name ? ` — ${subject.name}` : ''}`}
            wide
        >
            {/*
              * The container is what makes this a field.
              *
              * A bare label in `.modal__body` is nobody's child of the two
              * selectors that stack a label over its input, so the name — the
              * first thing in the dialog and the one thing it cannot be saved
              * without — rendered inline beside a box that filled none of the
              * width. The same trap `.settings-section` was added to App.css to
              * close, one level down.
              */}
            <div className="settings-form">
                <label>
                    <span>{t.looks.nameLabel}</span>
                    <input
                        value={name}
                        maxLength={120}
                        autoFocus
                        placeholder={t.references.presetNamePlaceholder}
                        onChange={(event) => setName(event.currentTarget.value)}
                    />
                </label>
            </div>

            <fieldset className="entity-image-generator__references">
                <legend>{t.looks.pictures}</legend>
                <p className="settings-hint">{t.looks.picturesHint}</p>
                {candidates.length > 0 ? (
                    <ul className="entity-image-generator__reference-list">
                        {candidates.map((candidate) => {
                            const directive = chosen.find((entry) => entry.id === candidate.id);
                            return (
                                <li key={candidate.id} className={directive ? 'is-selected' : undefined}>
                                    <button
                                        type="button"
                                        className="entity-image-generator__reference-summary"
                                        aria-pressed={Boolean(directive)}
                                        onClick={() => toggle(candidate)}
                                    >
                                        <img src={candidate.imageUrl} alt="" loading="lazy" />
                                        <span className="card-meta">{nameOf(candidate)}</span>
                                        {/* A tinted border was the only sign a picture
                                            was in the look, and colour alone may never
                                            carry a state here. */}
                                        {directive && (
                                            <span
                                                className="entity-image-generator__reference-selected"
                                                aria-hidden="true"
                                            >
                                                <Icon name="check" />
                                            </span>
                                        )}
                                    </button>
                                </li>
                            );
                        })}
                    </ul>
                ) : (
                    <p className="settings-hint">{t.media.noReferences}</p>
                )}

                {chosen.length === 1 && (
                    <label className="form-field">
                        <span>{t.references.instruction}</span>
                        <textarea
                            rows={2}
                            maxLength={300}
                            value={note}
                            placeholder={t.references.instructionPlaceholder}
                            onChange={(event) => setNote(event.currentTarget.value)}
                        />
                    </label>
                )}
                <label className="entity-image-generator__one-time">
                    <span>{t.looks.upload}</span>
                    <input
                        type="file"
                        accept="image/*"
                        onChange={(event) => {
                            const file = event.currentTarget.files?.[0];
                            event.currentTarget.value = '';
                            if (file) void upload(file);
                        }}
                    />
                </label>
            </fieldset>

            <FormFeedback error={error} saved={false} savedLabel="" />

            <div className="row-actions">
                <button type="button" onClick={onClose}>{t.media.cancel}</button>
                <button
                    type="button"
                    className="arcane-button"
                    disabled={!ready || busy}
                    onClick={() => void save()}
                >
                    <Icon name="check" /> {t.references.presetSave}
                </button>
            </div>
        </Modal>
    );
}

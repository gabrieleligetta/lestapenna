import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '../api/client';
import { actionErrorMessage } from '../api/errors';
import { useMentionOptions, useReferencePresets } from '../api/hooks';
import type { EntityImage, MediaEntityType, ReferencePreset } from '../api/types';
import { useT } from '../i18n';
import { ConfirmModal } from './ConfirmModal';
import { Empty } from './StateViews';
import { FormFeedback } from './FormFeedback';
import { Icon } from './icons';
import { LookEditor } from './LookEditor';

/**
 * The looks of one subject, on that subject's own sheet.
 *
 * A look is «Astrid in her pyjamas»: it exists because Astrid exists, and it is
 * meaningless anywhere else — so it is managed here, next to her pictures,
 * rather than in a campaign-wide list where every look of every subject piles up
 * and none of them is near the thing it is a look of.
 *
 * Nothing here spends anything. Choosing pictures and saying what each is for is
 * free; what costs money is generating with them, and that stays in the panel
 * above.
 */
export function EntityLooks({
    campaignId,
    entityType,
    entityId,
    subjectName,
    image,
}: {
    campaignId: string;
    entityType: MediaEntityType;
    entityId: string;
    subjectName?: string;
    /** The sheet's primary picture, shown here as the original look. */
    image?: EntityImage | null;
}) {
    const t = useT();
    const queryClient = useQueryClient();

    const [deleting, setDeleting] = useState<ReferencePreset | null>(null);
    const [editing, setEditing] = useState<ReferencePreset | null>(null);
    const [editorOpen, setEditorOpen] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [message, setMessage] = useState<string | null>(null);

    const { data: presets } = useReferencePresets(campaignId);
    // The same list the mention picker reads, so a look shows the token it will
    // actually answer to rather than one this panel guessed at.
    const { data: mentionOptions } = useMentionOptions(campaignId);

    const mine = (presets ?? []).filter((preset) => preset.entity_type === entityType
        && preset.entity_key === entityId);
    // How the subject is written in a description — the same lookup the picture
    // panel makes, so both call the primary portrait by the same name.
    const subjectMention = (mentionOptions ?? [])
        .find((option) => option.kind === entityType && option.key === entityId);

    async function remove(preset: ReferencePreset) {
        setDeleting(null);
        try {
            await apiFetch(`/campaigns/${campaignId}/reference-presets/${preset.id}`, { method: 'DELETE' });
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'reference-presets'] }),
                queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'mentions'] }),
            ]);
        } catch (reason) {
            setError(actionErrorMessage(reason, t));
        }
    }

    return (
        <section className="entity-looks">
            <div className="entity-looks__actions">
                <h4>{t.looks.title}</h4>
                <button
                    type="button"
                    onClick={() => { setEditing(null); setEditorOpen(true); }}
                >
                    <Icon name="plus" /> {t.looks.newTitle}
                </button>
            </div>
            <p className="settings-hint">{t.looks.intro}</p>
            <FormFeedback error={error} saved={message !== null} savedLabel={message ?? ''} />

            {/* The original look is not a preset — it is whichever gallery picture
                is primary, and `@Name` on its own resolves to it. It used to
                appear only inside the generator, so from here it looked like a
                variant somebody had forgotten to create: not editable, and not
                protected from a delete that would have made no sense. */}
            {image && subjectMention && (
                <ul className="looks-list">
                    <li>
                        <div className="looks-list__head">
                            <strong>{t.references.defaultLookFor(`@${subjectMention.token}`)}</strong>
                        </div>
                        <ul className="looks-list__entries">
                            <li>
                                <img src={image.thumbnailUrl} alt="" loading="lazy" />
                            </li>
                        </ul>
                        <p className="settings-hint">{t.looks.originalHint}</p>
                    </li>
                </ul>
            )}

            {/* «No looks yet» beneath a look that is plainly there would read as a
                contradiction: the original one is not a variant, but it is a look. */}
            {mine.length === 0 ? (!image || !subjectMention) && <Empty message={t.looks.empty} /> : (
                <ul className="looks-list">
                    {mine.map((preset) => {
                        const token = mentionOptions?.find(
                            (option) => option.kind === 'look' && option.key === preset.id,
                        )?.token;
                        return (
                            <li key={preset.id}>
                                <div className="looks-list__head">
                                    <strong>{preset.name}</strong>
                                    {token && <code className="mention-field__token">@{token}</code>}
                                    <div className="row-actions">
                                        <button
                                            type="button"
                                            className="icon-button"
                                            aria-label={`${t.crud.edit} ${preset.name}`}
                                            onClick={() => { setEditing(preset); setEditorOpen(true); }}
                                        >
                                            <Icon name="edit" />
                                        </button>
                                        <button
                                            type="button"
                                            className="icon-button icon-button--danger"
                                            aria-label={`${t.media.remove} ${preset.name}`}
                                            onClick={() => setDeleting(preset)}
                                        >
                                            <Icon name="trash" />
                                        </button>
                                    </div>
                                </div>
                                <ul className="looks-list__entries">
                                    {preset.entries.map((entry) => (
                                        <li key={entry.id}>
                                            <img src={pictureUrl(campaignId, entry.id)} alt="" loading="lazy" />
                                            {entry.instruction && <small>{entry.instruction}</small>}
                                        </li>
                                    ))}
                                </ul>
                            </li>
                        );
                    })}
                </ul>
            )}

            <LookEditor
                campaignId={campaignId}
                subject={{ entityType, entityKey: entityId, name: subjectName }}
                open={editorOpen}
                editing={editing}
                onClose={() => setEditorOpen(false)}
                onSaved={setMessage}
            />

            <ConfirmModal
                open={deleting !== null}
                title={t.looks.deleteTitle}
                question={t.looks.deleteMessage}
                busy={false}
                confirmLabel={t.media.remove}
                busyLabel={t.media.remove}
                onClose={() => setDeleting(null)}
                onConfirm={() => { if (deleting) void remove(deleting); }}
            />
        </section>
    );
}

/**
 * Where one of a look's pictures is served from.
 *
 * Two prefixes, because a look may hold pictures from two places: a catalogued
 * reference, and a picture out of the subject's own gallery.
 */
function pictureUrl(campaignId: string, id: string): string {
    const [kind, key] = id.split(':', 2);
    return kind === 'media'
        ? `/api/v1/campaigns/${campaignId}/media/${key}/display`
        : `/api/v1/campaigns/${campaignId}/references/${key}/image`;
}

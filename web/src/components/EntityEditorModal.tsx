import { useEffect, useState, type FormEvent } from 'react';
import { useCampaignSessions, useEntityMutations } from '../api/hooks';
import type { CrudEntityType, EntityRow, SessionSummary } from '../api/types';
import { useLocale, useT } from '../i18n';
import type { Messages } from '../i18n/messages';
import {
    ENTITY_FORM_FIELDS,
    firstFormError,
    sessionOptionLabel,
    toFormValues,
    toMutationBody,
    type FormFieldSpec,
    type FormValues,
} from '../routes/entityFormConfig';
import { DescriptionOwnershipControl } from './DescriptionOwnership';
import { Modal } from './Modal';
import { statusLabel } from './statusPresentation';

/**
 * The families whose RAG sync regenerates the description with AI.
 *
 * Saving calls nothing right now — the CRUD only touches SQLite — but it marks
 * the row `rag_sync_needed`, and at the next session's sync
 * `bard/sync/<family>.ts` invokes the bio generator with the configured model:
 * a real provider cost, only deferred and batched.
 *
 * Outside the list: inventory, whose sync does not invoke AI at all, and the
 * timeline, which ingests the event's text without rewriting it.
 *
 * NPCs used to be outside it too, on the grounds that their sync takes the
 * `manual_description` as it stands and skips the call. That was true of a
 * single-entity path nothing called, and it was the wrong half of the question
 * anyway: whether a model gets asked depends on who owns the description, not
 * on the family. Hence the checkbox below the field, and the indicator that
 * follows it rather than the entity type.
 *
 * No confirmation modal with an upfront estimate, unlike the quest audit: the
 * cost is not attributable to this single save (the entity may already have
 * been marked) and the prompt depends on the history at sync time, so an
 * estimate here would be made up.
 */
const REGENERATES_WITH_AI: ReadonlySet<CrudEntityType> = new Set<CrudEntityType>([
    'npcs',
    'locations',
    'factions',
    'quests',
    'artifacts',
    'bestiary',
]);

/** A field on its own, two short ones sharing a line, or the description with its ownership. */
type FieldGroup =
    | { kind: 'single'; field: FormFieldSpec }
    | { kind: 'pair'; fields: [FormFieldSpec, FormFieldSpec] }
    | { kind: 'prose'; field: FormFieldSpec; ownership: FormFieldSpec };

/** A choice, a count: short answers that do not deserve a line each. */
const isShort = (field: FormFieldSpec) => field.type === 'enum' || field.type === 'int';

/**
 * Turns the flat field list into what the eye should meet.
 *
 * Every family was a single column of identical rows — a name, a status, a type and a body of
 * prose all claiming the same width and the same weight — so the form read as a pile rather
 * than as a record with a shape. Two answers that fit in a few characters now share a line,
 * which is both truer to their size and shorter to walk down.
 *
 * The ownership checkbox leaves the stack entirely: it is not a field, it is a sentence about
 * the description, and it is returned attached to it.
 */
function groupFields(fields: readonly FormFieldSpec[]): FieldGroup[] {
    const ownership = fields.find((field) => field.key === 'description_is_manual');
    const rest = fields.filter((field) => field !== ownership);
    const groups: FieldGroup[] = [];

    for (let index = 0; index < rest.length; index += 1) {
        const field = rest[index];
        if (ownership && field.key === 'description') {
            groups.push({ kind: 'prose', field, ownership });
            continue;
        }
        const next = rest[index + 1];
        if (isShort(field) && next && isShort(next)) {
            groups.push({ kind: 'pair', fields: [field, next] });
            index += 1;
            continue;
        }
        groups.push({ kind: 'single', field });
    }
    return groups;
}

/** The enum options are API keys: here we look up the translation that exists. */
function optionLabel(t: Messages, fieldKey: string, value: string): string {
    if (fieldKey === 'category') return t.inventory.categories[value as keyof typeof t.inventory.categories] ?? value;
    if (fieldKey === 'event_type') return t.timeline.types[value as keyof typeof t.timeline.types] ?? value;
    if (fieldKey === 'type' && (value === 'MAJOR' || value === 'MINOR')) return t.quests.types[value];
    // Faction status and type share the status vocabulary, which already has
    // its own localized map with a fallback to the raw value.
    return statusLabel(t, value);
}

function Field({
    field,
    value,
    disabled,
    onChange,
    sessions = [],
}: {
    field: FormFieldSpec;
    value: string;
    disabled: boolean;
    onChange: (value: string) => void;
    /** Only read by a `session` field. */
    sessions?: readonly SessionSummary[];
}) {
    const t = useT();
    const { locale } = useLocale();
    const label = t.fields[field.labelKey];

    if (field.type === 'bool') {
        return (
            <label className="settings-form__check entity-editor__checkbox">
                <input
                    type="checkbox"
                    checked={value === 'true'}
                    disabled={disabled}
                    onChange={(event) => onChange(event.currentTarget.checked ? 'true' : 'false')}
                />
                <span>{label}</span>
            </label>
        );
    }

    return (
        <label className="form-field">
            <span>
                {label}
                {field.required && <span aria-hidden="true"> *</span>}
            </span>
            {field.type === 'longtext' ? (
                <textarea
                    rows={field.rows ?? 5}
                    maxLength={field.maxLength ?? 12000}
                    value={value}
                    disabled={disabled}
                    required={field.required}
                    onChange={(event) => onChange(event.currentTarget.value)}
                />
            ) : field.type === 'enum' ? (
                <select value={value} disabled={disabled} onChange={(event) => onChange(event.currentTarget.value)}>
                    {(field.values ?? []).map((option) => (
                        <option key={option} value={option}>{optionLabel(t, field.key, option)}</option>
                    ))}
                </select>
            ) : field.type === 'session' ? (
                <select value={value} disabled={disabled} onChange={(event) => onChange(event.currentTarget.value)}>
                    <option value="">{t.crud.noSession}</option>
                    {/* Beyond the loaded page (or still loading): kept as is, so saving does not clear it. */}
                    {value && !sessions.some((session) => session.session_id === value) && (
                        <option value={value}>{value}</option>
                    )}
                    {sessions.map((session) => (
                        <option key={session.session_id} value={session.session_id}>
                            {sessionOptionLabel(session, t.fields.session, locale)}
                        </option>
                    ))}
                </select>
            ) : field.type === 'int' ? (
                <input
                    type="number"
                    inputMode="numeric"
                    min={field.min}
                    max={field.max}
                    value={value}
                    disabled={disabled}
                    onChange={(event) => onChange(event.currentTarget.value)}
                />
            ) : (
                <input
                    type="text"
                    maxLength={field.maxLength ?? 200}
                    value={value}
                    disabled={disabled}
                    required={field.required}
                    onChange={(event) => onChange(event.currentTarget.value)}
                />
            )}
            {field.type === 'stringList' && <small className="field-hint">{t.crud.listHint}</small>}
        </label>
    );
}

/**
 * Editor for any campaign entity, create or edit.
 *
 * The form is generated from the schema in `entityFormConfig.ts`, which mirrors
 * the backend registry: adding a field to a family is one line in two files,
 * not a new component. `QuestEditorModal` was the hand-written version of this,
 * for a single family.
 */
export function EntityEditorModal({
    open,
    onClose,
    campaignId,
    entityType,
    entityLabel,
    row,
}: {
    open: boolean;
    /** `saved` is true when the modal closes after a successful save. */
    onClose: (saved?: boolean) => void;
    campaignId: string;
    entityType: CrudEntityType;
    /** Localized name of the family, for the modal's title. */
    entityLabel: string;
    /** The row to edit; absent for a creation. */
    row?: EntityRow | null;
}) {
    const t = useT();
    const fields = ENTITY_FORM_FIELDS[entityType];
    const { createEntity, updateEntity, busy, error, setError } = useEntityMutations(campaignId, entityType);
    const hasSessionField = fields.some((field) => field.type === 'session');
    const { data: sessionPage } = useCampaignSessions(open && hasSessionField ? campaignId : '');
    const sessions = sessionPage?.items ?? [];
    const [values, setValues] = useState<FormValues>({});
    const [localError, setLocalError] = useState<string | null>(null);

    const shortId = typeof row?.short_id === 'string' ? row.short_id : null;

    // On opening, or for another entity — never because the row was refetched. A newer copy of
    // the same entity arriving mid-edit used to replace what was being typed, silently, so the
    // save that followed sent the stored values back. Hence the id here and not `row`.
    useEffect(() => {
        if (!open) return;
        setValues(toFormValues(fields, row));
        setLocalError(null);
        setError(null);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, shortId, fields, setError]);

    const title = row ? t.crud.editTitle(entityLabel) : t.crud.createTitle(entityLabel);

    async function submit(event: FormEvent) {
        event.preventDefault();
        if (busy) return;

        const invalid = firstFormError(fields, values, t);
        if (invalid) {
            setLocalError(invalid);
            return;
        }
        setLocalError(null);

        const body = toMutationBody(fields, values);
        const saved = shortId ? await updateEntity(shortId, body) : await createEntity(body);
        if (saved) onClose(true);
    }

    return (
        <Modal open={open} onClose={() => !busy && onClose(false)} title={title}>
            <form className="entity-editor" onSubmit={(event) => void submit(event)}>
                <h2>{title}</h2>
                {groupFields(fields).map((group) => {
                    const set = (key: string) => (next: string) =>
                        setValues((current) => ({ ...current, [key]: next }));

                    if (group.kind === 'pair') {
                        return (
                            <div className="entity-editor__pair" key={group.fields[0].key}>
                                {group.fields.map((field) => (
                                    <Field
                                        key={field.key}
                                        field={field}
                                        value={values[field.key] ?? ''}
                                        disabled={busy}
                                        onChange={set(field.key)}
                                    />
                                ))}
                            </div>
                        );
                    }

                    if (group.kind === 'prose') {
                        return (
                            <div className="entity-editor__prose" key={group.field.key}>
                                <Field
                                    field={group.field}
                                    value={values[group.field.key] ?? ''}
                                    disabled={busy}
                                    onChange={set(group.field.key)}
                                />
                                <DescriptionOwnershipControl
                                    checked={values[group.ownership.key] === 'true'}
                                    disabled={busy}
                                    showCost={REGENERATES_WITH_AI.has(entityType)}
                                    onChange={(next) => set(group.ownership.key)(next ? 'true' : 'false')}
                                />
                            </div>
                        );
                    }

                    return (
                        <Field
                            key={group.field.key}
                            field={group.field}
                            value={values[group.field.key] ?? ''}
                            disabled={busy}
                            onChange={set(group.field.key)}
                            sessions={sessions}
                        />
                    );
                })}
                {(localError || error) && <p role="alert" className="form-error">{localError ?? error}</p>}
                <div className="modal-actions">
                    <button type="button" onClick={() => onClose(false)} disabled={busy}>
                        {t.crud.cancel}
                    </button>
                    <button type="submit" disabled={busy}>
                        {busy ? t.crud.saving : t.crud.save}
                    </button>
                </div>
            </form>
        </Modal>
    );
}

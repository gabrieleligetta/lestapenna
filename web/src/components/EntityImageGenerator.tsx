import { useEffect, useRef, useState } from 'react';
import { costRange } from './AiCostConfirmationModal';
import { useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '../api/client';
import { actionErrorMessage } from '../api/errors';
import {
    useAiJob,
    useEntityProfile,
    useGenerationReferences,
    useMentionOptions,
    usePendingImageJob,
    useReferencePresets,
} from '../api/hooks';
import { MAX_REFERENCE_IMAGES, carriesLikeness } from '../api/types';
import type {
    AiJobAccepted,
    CastContribution,
    PromptMention,
    EntityImage,
    ImageGenerationEstimate,
    ImageGenerationMode,
    ImageShot,
    MediaEntityType,
    ReferenceCandidate,
    ReferenceDirective,
    ReferenceRole,
} from '../api/types';
import { useLocale, useT } from '../i18n';
import { AiCostConfirmationModal, type AiCostConfirmation } from './AiCostConfirmationModal';
import { AiCostIndicator } from './AiCostIndicator';
import { formatAiMoney } from './aiCostFormatting';
import { FormFeedback } from './FormFeedback';
import { Icon } from './icons';
import { ImageLightbox } from './ImageLightbox';
import { LookEditor } from './LookEditor';
import { MentionTextarea } from './MentionTextarea';
import { jobErrorMessage } from '../aiJobError';

const MODES: ImageGenerationMode[] = ['auto', 'prompt', 'mixed'];

/**
 * Asking the AI for an entity's picture.
 *
 * **Everything here is arranged around the fact that this costs real money on
 * somebody else's account.** A portrait is worth several hundred chat messages,
 * so it follows the same four steps as every other paid action in the app: the
 * coins indicator on the trigger, an estimate fetched before the click, the
 * shared confirmation modal, and the actual figure shown afterwards. When the
 * model's rate is unknown the modal says so — it never implies free.
 *
 * **Nothing is applied until it is accepted.** The generated picture comes back
 * as a preview and waits: replacing what is on a sheet with something the person
 * has not seen would be the wrong default for an irreversible-feeling change.
 *
 * **A generated picture remembers how it was asked for.** Reopening the panel
 * restores the mode and the person's own words into an editable field, so the
 * same request can be repeated as it was or adjusted first — which is what makes
 * iterating on a portrait cheap in effort, though never in money: every run goes
 * through the confirmation again.
 */
export function EntityImageGenerator({
    campaignId,
    entityType,
    entityId,
    image,
    onGenerated,
}: {
    campaignId: string;
    entityType: MediaEntityType;
    entityId: string;
    image?: EntityImage | null;
    onGenerated: () => Promise<void> | void;
}) {
    const t = useT();
    const { locale } = useLocale();
    const queryClient = useQueryClient();
    // What the picture will actually be built from. Worth saying before the
    // click rather than after: the two paths do not produce comparable
    // likenesses, and the weaker one is the one a new table lands on.
    const { data: profile } = useEntityProfile(campaignId, entityType, entityId);
    const { data: candidates } = useGenerationReferences(campaignId, entityType, entityId);
    // Fetched once for the whole panel: the list a description picks its names
    // from is small, and one already in the browser is the difference between a
    // suggestion that appears as `@` is typed and one that arrives later.
    const { data: mentionOptions } = useMentionOptions(campaignId);
    const { data: presets } = useReferencePresets(campaignId);
    const looks = (presets ?? []).filter(preset => preset.entity_type === entityType
        && preset.entity_key === entityId);
    /**
     * How the subject is written in a description, for the card that *is* that
     * name. The gallery can hold several pictures; only the primary one is what
     * `@Tabita` resolves to, and until it said so the card carrying the subject's
     * own likeness looked like any other reference in the list.
     */
    const subjectMention = (mentionOptions ?? [])
        .find(option => option.kind === entityType && option.key === entityId);
    const defaultLookId = image ? `media:${image.id}` : null;

    const [mode, setMode] = useState<ImageGenerationMode>(image?.generationMode ?? 'auto');
    const [prompt, setPrompt] = useState(image?.generationPrompt ?? '');
    // The job this panel is following. It is an id and not the picture itself,
    // because the work outlives this component: closing the dialog, changing
    // page or losing the connection no longer throws away what was paid for.
    const [jobId, setJobId] = useState<string | null>(null);
    // How the picture should be taken, and what it may look at. Both start
    // empty: the shot falls back to what every portrait had until now, and a
    // reference travels only when somebody ticks it, because each one is
    // tokens on their own account.
    const [shot, setShot] = useState<ImageShot>(image?.generationRequest?.shot ?? {});
    // The names picked out of the register, travelling beside the words rather
    // than inside them: an NPC renamed tomorrow must not turn a saved request
    // into a request for somebody else.
    const [mentions, setMentions] = useState<PromptMention[]>([]);
    const [cast, setCast] = useState<CastContribution[]>([]);
    const [pendingAnalyses, setPendingAnalyses] = useState(0);
    const [references, setReferences] = useState<ReferenceDirective[]>([]);
    const preselectionKey = useRef<string | null>(null);
    // Pictures handed to this one generation: kept privately long enough for
    // the durable job, then deleted without entering gallery or catalogue.
    const [oneTime, setOneTime] = useState<ReferenceCandidate[]>([]);
    const [estimate, setEstimate] = useState<AiCostConfirmation | null>(null);
    const [busy, setBusy] = useState<'estimating' | 'generating' | 'keeping' | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [message, setMessage] = useState<string | null>(null);
    const [previewZoomed, setPreviewZoomed] = useState(false);
    // Which reference is being looked at. The card itself cannot open it: the
    // whole card is the button that ticks the picture, and a click there means
    // «send this one with the request» — so looking at it gets its own control
    // in the corner rather than taking that meaning away.
    const [zoomedReference, setZoomedReference] = useState<string | null>(null);
    /** Keeping what is ticked here, instead of rebuilding it in the look editor. */
    const [savingLook, setSavingLook] = useState(false);

    const { data: pending } = usePendingImageJob(campaignId, entityType, entityId);
    const { data: job } = useAiJob(campaignId, jobId);
    const drawing = job?.status === 'queued' || job?.status === 'running';
    const ready_to_review = job?.status === 'awaiting_review';

    // Reopening on an entity whose picture was generated should offer to repeat
    // that request, not start from a blank one.
    useEffect(() => {
        setMode(image?.generationMode ?? 'auto');
        setPrompt(image?.generationPrompt ?? '');
        setShot(image?.generationRequest?.shot ?? {});
        setMentions([]);
        setCast([]);
        preselectionKey.current = null;
    }, [entityId, image?.id, image?.generationMode, image?.generationPrompt, image?.generationRequest]);

    // Context defaults are a visible starting point, never an invisible server
    // choice. A saved AI picture instead restores its immutable request so a
    // repeat really is a repeat. Scratch inputs are intentionally not reusable.
    useEffect(() => {
        if (!candidates) return;
        const key = `${entityId}:${image?.id ?? 'new'}`;
        if (preselectionKey.current === key) return;
        preselectionKey.current = key;
        const saved = image?.generationRequest?.references
            ?.filter((reference) => reference.scope !== 'scratch')
            .filter((reference) => candidates.some((candidate) => candidate.id === reference.id))
            .map(({ id, roles, instruction, priority }) => ({ id, roles, instruction, priority }));
        const defaults = withoutDuplicateRoles(
            candidates
                .filter((candidate) => candidate.auto_selected)
                // Identity first: if six style/livery references exist, the
                // current portrait must not be the seventh input silently omitted.
                .sort((a, b) => defaultCandidatePriority(a) - defaultCandidatePriority(b))
                .slice(0, MAX_REFERENCE_IMAGES)
                .map((candidate, index) => directiveFor(candidate, index + 1)),
        );
        setReferences(normalizePriorities(saved?.length ? saved : defaults));
    }, [candidates, entityId, image?.id, image?.generationRequest]);

    /*
     * Picks up a generation already under way for this entity.
     *
     * This is the whole point of the register, seen from the interface: the
     * modal can be closed, the page navigated away from, the browser reloaded,
     * the server redeployed — and the picture is still there to be accepted,
     * because it was never living in this component's state.
     */
    useEffect(() => {
        if (!jobId && pending) setJobId(pending.id);
    }, [jobId, pending]);

    const base = `/campaigns/${campaignId}/${entityType}/${encodeURIComponent(entityId)}/image/generate`;
    const needsPrompt = mode !== 'auto';
    const hasDossier = Boolean(profile?.appearance && Object.keys(profile.appearance).length > 0);
    /*
     * What the campaign knows the subject looks like: the analysed dossier, or a
     * picture that was ticked as being of the subject. The second half is not a
     * convenience — a table meeting an NPC for the first time has photographs of
     * them and nothing else, and the gate used to leave them with a dead button
     * and no way to make it live. The server decides this from the same list of
     * tags, and refusing here is only so the refusal arrives before the click.
     */
    const hasLikeness = hasDossier || carriesLikeness(references);
    const ready = (!needsPrompt || prompt.trim() !== '') && (mode === 'prompt' || hasLikeness);
    const allCandidates = [...(candidates ?? []), ...oneTime];

    function draft() {
        return {
            mode,
            prompt: prompt.trim() || null,
            shot,
            references: normalizePriorities(references),
            mentions,
        };
    }

    /** Fetches the price and opens the confirmation. Nothing is spent yet. */
    async function askForConfirmation() {
        setBusy('estimating');
        setError(null);
        setMessage(null);
        try {
            const quote = await apiFetch<ImageGenerationEstimate>(`${base}/estimate`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(draft()),
            });
            // The server decided who gets a picture and who only gets words.
            // It is shown next to the price rather than after it, because it is
            // the part of the answer somebody would otherwise only discover in
            // the result they already paid for.
            setCast(quote.cast ?? []);
            setPendingAnalyses(quote.appearance_analyses ?? 0);
            setEstimate({
                action: t.media.generateTitle,
                scope: quote.text_model
                    ? `${quote.provider} · ${quote.model} + ${quote.text_provider} · ${quote.text_model}`
                    : undefined,
                provider: quote.provider,
                model: quote.model,
                billable: quote.billable,
                estimatedCostEur: costRange(quote.estimated_cost_eur),
                estimatedCostUsd: costRange(quote.estimated_cost_usd),
            });
        } catch (reason) {
            setError(actionErrorMessage(reason, t));
        } finally {
            setBusy(null);
        }
    }

    /** Uploads a picture for this generation only, and ticks it: asking for it was the choice. */
    async function addOneTime(file: File) {
        setError(null);
        if (references.length >= MAX_REFERENCE_IMAGES) {
            setError(t.references.referenceLimit);
            return;
        }
        try {
            const body = new FormData();
            body.append('file', file);
            const held = await apiFetch<ReferenceCandidate>(
                `/campaigns/${campaignId}/references/one-time`,
                { method: 'POST', body },
            );
            setOneTime((current) => [...current, held]);
            setReferences((current) => {
                if (current.length >= MAX_REFERENCE_IMAGES) {
                    setError(t.references.referenceLimit);
                    return current;
                }
                return normalizePriorities([...current, directiveFor(held, current.length + 1)]);
            });
        } catch (reason) {
            setError(actionErrorMessage(reason, t));
        }
    }

    async function generate() {
        setBusy('generating');
        setError(null);
        try {
            const accepted = await apiFetch<AiJobAccepted>(base, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(draft()),
            });
            setJobId(accepted.job_id);
            setEstimate(null);
        } catch (reason) {
            setError(actionErrorMessage(reason, t));
            setEstimate(null);
        } finally {
            setBusy(null);
        }
    }

    /*
     * A one-time picture lives exactly as long as the decision it feeds.
     *
     * It survives «generate again» — that is the whole point of holding it —
     * but keeping or discarding the result deletes it on the server, so leaving
     * it ticked here would send an id that no longer resolves.
     */
    function forgetOneTime() {
        setOneTime([]);
        setReferences((current) => normalizePriorities(
            current.filter((reference) => !reference.id.startsWith('scratch:')),
        ));
    }

    async function keep() {
        if (!jobId) return;
        setBusy('keeping');
        setError(null);
        try {
            await apiFetch<EntityImage>(`${base}/${encodeURIComponent(jobId)}/commit`, {
                method: 'POST',
            });
            setJobId(null);
            forgetOneTime();
            await queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId] });
            await queryClient.invalidateQueries({ queryKey: ['me', 'ai-jobs'] });
            await onGenerated();
            setMessage(t.media.updated);
        } catch (reason) {
            setError(actionErrorMessage(reason, t));
        } finally {
            setBusy(null);
        }
    }

    async function discard() {
        if (!jobId) return;
        const id = jobId;
        setJobId(null);
        setError(null);
        forgetOneTime();
        // Refusing a picture puts the panel back where it started, which from
        // here looks like nothing happened at all: say it did, since the money
        // is spent either way and silence reads as a broken button.
        setMessage(t.media.discarded);
        await apiFetch<void>(`${base}/${encodeURIComponent(id)}`, { method: 'DELETE' })
            .catch((reason) => {
                // The panel is already back where it started, which is what the
                // optimistic message above is for — but the picture is still on
                // the server and will be sitting here again on the next load.
                // Claiming it was discarded is worse than having said nothing.
                setMessage(null);
                setError(actionErrorMessage(reason, t));
            });
        await queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'image-pending'] });
        await queryClient.invalidateQueries({ queryKey: ['me', 'ai-jobs'] });
    }

    return (
        <section className="entity-image-generator" aria-label={t.media.generateTitle}>
            <h3>{t.media.generateTitle}</h3>
            <p className="settings-hint">{t.media.generateHint}</p>

            {mode !== 'prompt' && (
                <p className="settings-hint">
                    {profile?.appearance_text
                        ? t.media.drawnFromDossier
                        : hasLikeness ? t.media.drawnFromReferences : t.media.drawnWithoutDossier}
                    {references.length > 0 && (
                        <> {t.media.referencesUsed(references.length)}</>
                    )}
                </p>
            )}

            <fieldset className="entity-image-generator__modes">
                <legend>
                    <span>{t.media.sourceTitle}</span>
                    <small>{t.media.sourceHint}</small>
                </legend>
                {MODES.map((option) => (
                    <label key={option} className="settings-form__check">
                        <input
                            type="radio"
                            name={`image-mode-${entityId}`}
                            checked={mode === option}
                            disabled={busy !== null}
                            onChange={() => { setMode(option); setMessage(null); }}
                        />
                        <span>
                            {t.media[MODE_LABEL[option]]}
                            <small>{t.media[MODE_HINT[option]]}</small>
                        </span>
                    </label>
                ))}
            </fieldset>

            {needsPrompt && (
                <label>
                    <span>{t.media.promptLabel}</span>
                    <MentionTextarea
                        value={prompt}
                        onChange={(next) => { setPrompt(next); setMessage(null); }}
                        mentions={mentions}
                        onMentionsChange={setMentions}
                        options={mentionOptions ?? []}
                        rows={3}
                        maxLength={1000}
                        disabled={busy !== null}
                        placeholder={t.media.promptPlaceholder}
                    />
                    {cast.length > 0 && (
                        <div className="entity-image-generator__cast">
                            <strong>{t.media.castTitle}</strong>
                            <ul>
                                {cast.map((member) => (
                                    <li key={`${member.kind}:${member.name}`}>
                                        <span className={`mention-chip mention-chip--${member.kind}`}>
                                            {t.media.mentionKind[member.kind]}
                                        </span>
                                        <span className="entity-image-generator__cast-name">{member.name}</span>
                                        <small>
                                            {member.contribution === 'image'
                                                ? t.media.castImage
                                                : member.contribution === 'text'
                                                    ? t.media.castText
                                                    : t.media.castNameOnly}
                                        </small>
                                    </li>
                                ))}
                            </ul>
                            {pendingAnalyses > 0 && (
                                <p className="settings-hint">{t.media.castAnalyses(pendingAnalyses)}</p>
                            )}
                        </div>
                    )}
                </label>
            )}

            {!ready_to_review && (
                <details className="entity-image-generator__advanced">
                    <summary>
                        <span>{t.media.advancedTitle}</span>
                        <small>{t.media.advancedSummary(references.length)}</small>
                    </summary>
                    <div className="entity-image-generator__advanced-body">
                    <fieldset className="entity-image-generator__shot">
                    <legend>{t.media.shot}</legend>
                    <p className="settings-hint">{t.media.shotHint}</p>
                    <div className="entity-image-generator__shot-grid">
                        <ShotSelect
                            label={t.media.framing}
                            value={shot.framing ?? ''}
                            options={FRAMINGS[profile?.kind ?? 'person']}
                            onChange={(value) => setShot((current) => ({ ...current, framing: value as never }))}
                        />
                        {shot.framing !== 'sheet' && profile?.kind !== 'place' && profile?.kind !== 'object' && (
                            <ShotSelect
                                label={t.media.pose}
                                value={shot.pose ?? ''}
                                options={POSES}
                                onChange={(value) => setShot((current) => ({ ...current, pose: value as never }))}
                            />
                        )}
                        {shot.framing !== 'sheet' && (
                            <>
                                <ShotSelect
                                    label={t.media.light}
                                    value={shot.light ?? ''}
                                    options={LIGHTS}
                                    onChange={(value) => setShot((current) => ({ ...current, light: value as never }))}
                                />
                                <ShotSelect
                                    label={t.media.background}
                                    value={shot.background ?? ''}
                                    options={BACKGROUNDS}
                                    onChange={(value) => setShot((current) => ({ ...current, background: value as never }))}
                                />
                            </>
                        )}
                    </div>
                    {/*
                      * A sheet carries its own light and ground and every view it
                      * holds, so the server ignores the other three controls.
                      * Leaving them on screen would offer a reference sheet by
                      * candlelight and then not draw one.
                      */}
                    {shot.framing === 'sheet' && <p className="settings-hint">{t.media.sheetHint}</p>}
                </fieldset>

                <fieldset className="entity-image-generator__references">
                    <legend>{t.media.referencePicker}</legend>
                    <p className="settings-hint">{t.media.referencePickerHint}</p>
                    {/* This subject's own looks, and only those: a look is a
                        selection of *these* pictures, so one saved on another
                        sheet would arrive naming nothing this panel can reach.
                        They are made and corrected below, under the gallery. */}
                    <div className="entity-image-generator__presets">
                        <label>
                            <span className="visually-hidden">{t.references.presetApply}</span>
                            <select
                                value=""
                                disabled={busy !== null || looks.length === 0}
                                aria-label={t.references.presetApply}
                                onChange={(event) => {
                                    const preset = looks.find((item) => item.id === event.currentTarget.value);
                                    if (!preset) return;
                                    // Only what this subject can actually reach:
                                    // a preset outlives the pictures it names.
                                    const usable = preset.entries.filter((entry) => allCandidates
                                        .some((candidate) => candidate.id === entry.id));
                                    setReferences(normalizePriorities(usable));
                                    setMessage(usable.length < preset.entries.length
                                        ? t.references.presetPartial
                                        : null);
                                }}
                            >
                                <option value="">{t.references.presetApply}</option>
                                {looks.map((preset) => (
                                    <option key={preset.id} value={preset.id}>{preset.name}</option>
                                ))}
                            </select>
                        </label>
                        {/* The other half of the select above: a selection made
                            here used to be keepable only by building it a second
                            time, from memory, in the editor under the gallery. */}
                        <button
                            type="button"
                            className="text-button"
                            disabled={busy !== null || references.length === 0}
                            onClick={() => setSavingLook(true)}
                        >
                            <Icon name="check" /> {t.references.presetSave}
                        </button>
                    </div>
                    {allCandidates.length > 0 ? (
                        <ul className="entity-image-generator__reference-list">
                            {allCandidates.map((candidate) => {
                                const directive = references.find((reference) => reference.id === candidate.id);
                                return (
                                <li key={candidate.id} className={directive ? 'is-selected' : undefined}>
                                    <button
                                        type="button"
                                        className="entity-image-generator__reference-summary"
                                        aria-pressed={Boolean(directive)}
                                        disabled={busy !== null}
                                        onClick={() => {
                                            const checked = !directive;
                                            setReferences((current) => {
                                                if (!checked) {
                                                    return normalizePriorities(current.filter((item) => item.id !== candidate.id));
                                                }
                                                if (current.length >= MAX_REFERENCE_IMAGES) {
                                                    setError(t.references.referenceLimit);
                                                    return current;
                                                }
                                                setError(null);
                                                return normalizePriorities([
                                                    ...current,
                                                    directiveFor(candidate, current.length + 1),
                                                ]);
                                            });
                                        }}
                                    >
                                        <img src={candidate.imageUrl} alt="" loading="lazy" />
                                        <span className="card-meta">
                                            {candidate.label ?? t.media.referenceScopes[candidate.scope]}
                                        </span>
                                        {/* Where the standing instruction is actually
                                            noticed: a picture that arrives ticked every
                                            time looked, until now, like a picture the
                                            panel had guessed at. */}
                                        {candidate.id === defaultLookId && subjectMention ? (
                                            <span className="entity-image-generator__reference-always">
                                                {t.references.defaultLookFor(`@${subjectMention.token}`)}
                                            </span>
                                        ) : candidate.auto_selected ? (
                                            <span className="entity-image-generator__reference-always">
                                                {t.references.alwaysUsed}
                                            </span>
                                        ) : null}
                                        {directive && (
                                            <span className="entity-image-generator__reference-selected" aria-hidden="true">
                                                <Icon name="check" />
                                            </span>
                                        )}
                                    </button>
                                    <button
                                        type="button"
                                        className="entity-image-generator__reference-zoom"
                                        aria-label={t.media.enlarge}
                                        onClick={() => setZoomedReference(candidate.id)}
                                    >
                                        <Icon name="search" />
                                    </button>
                                </li>
                                );
                            })}
                        </ul>
                    ) : (
                        <p className="settings-hint">{t.media.noReferences}</p>
                    )}

                    <label className="entity-image-generator__one-time">
                        <span>
                            {t.media.oneTimeReference}
                            <small>{t.media.oneTimeReferenceHint}</small>
                        </span>
                        <input
                            type="file"
                            accept="image/jpeg,image/png,image/webp"
                            disabled={busy !== null || references.length >= MAX_REFERENCE_IMAGES}
                            onChange={(event) => {
                                const file = event.target.files?.[0];
                                event.target.value = '';
                                if (file) void addOneTime(file);
                            }}
                        />
                    </label>
                    <p className="settings-hint">{t.media.rightsHint}</p>
                    <ImageLightbox
                        src={allCandidates.find((candidate) => candidate.id === zoomedReference)?.imageUrl ?? ''}
                        alt={allCandidates.find((candidate) => candidate.id === zoomedReference)?.label
                            ?? t.media.referencePicker}
                        images={allCandidates.map((candidate) => ({
                            src: candidate.imageUrl,
                            alt: candidate.label ?? t.media.referenceScopes[candidate.scope],
                        }))}
                        open={zoomedReference !== null}
                        onClose={() => setZoomedReference(null)}
                    />

                </fieldset>
                    </div>
                </details>
            )}

            {ready_to_review && job ? (
                <div className="entity-image-generator__preview">
                    <button
                        type="button"
                        className="entity-image-generator__preview-zoom"
                        aria-label={t.media.enlarge}
                        onClick={() => setPreviewZoomed(true)}
                    >
                        <img
                            src={`/api/v1${base}/${encodeURIComponent(job.id)}/preview`}
                            alt={t.media.preview}
                        />
                    </button>
                    <ImageLightbox
                        src={`/api/v1${base}/${encodeURIComponent(job.id)}/preview`}
                        alt={t.media.preview}
                        open={previewZoomed}
                        onClose={() => setPreviewZoomed(false)}
                    />
                    <p className="settings-hint">{t.media.previewHint}</p>
                    <p className="settings-hint">
                        {t.media.generatedWith(job.provider ?? '', job.model ?? '')}
                        {' · '}
                        {job.cost_usd === null
                            ? t.media.costUnknown
                            : t.media.actualCost(
                                formatAiMoney(job.cost_eur ?? job.cost_usd, job.cost_eur === null ? 'USD' : 'EUR', locale),
                            )}
                    </p>
                    <div className="entity-image-generator__actions">
                        <button type="button" className="primary" disabled={busy !== null} onClick={() => void keep()}>
                            {busy === 'keeping' ? t.media.keeping : t.media.keep}
                        </button>
                        {/* Generating again spends again, so it goes back through
                            the confirmation like any first run would. */}
                        <button type="button" disabled={busy !== null} onClick={() => void askForConfirmation()}>
                            {t.media.regenerate}
                        </button>
                        <button type="button" className="text-button" disabled={busy !== null} onClick={() => void discard()}>
                            {t.media.discard}
                        </button>
                    </div>
                </div>
            ) : (
                <span className="ai-cost-action">
                    <button
                        type="button"
                        className="primary"
                        disabled={busy !== null || drawing || !ready}
                        onClick={() => void askForConfirmation()}
                    >
                        <Icon name="sparkles" />
                        {drawing || busy === 'generating'
                            ? t.media.generating
                            : busy === 'estimating'
                                ? t.aiCost.loadingEstimate
                                : image?.source === 'ai' ? t.media.regenerate : t.media.generate}
                    </button>
                    <AiCostIndicator
                        label={t.aiCost.indicatorLabel}
                        description={t.aiCost.indicatorDescription}
                    />
                </span>
            )}

            {/* A disabled button that does not say why is a dead end: this is
                the one place someone is looking when they wonder why nothing
                happens, and it names the two ways forward. */}
            {!ready_to_review && !ready && busy === null && !drawing && (
                <p className="settings-hint" role="status">
                    {mode !== 'prompt' && !hasLikeness ? t.media.needsLikeness : t.media.needsPrompt}
                </p>
            )}

            {drawing && (
                /* Said here as well as in the corner card, because someone
                   watching this panel should not have to look elsewhere — and
                   because leaving is now safe, which is worth telling them. */
                <p className="settings-hint" role="status">{t.media.drawingInBackground}</p>
            )}

            {job?.status === 'failed' && (
                <p className="form-error" role="alert">
                    {job.error_kind === 'interrupted'
                        ? t.media.jobInterrupted
                        : jobErrorMessage(job, t)}
                </p>
            )}

            {image?.source === 'ai' && image.generationPrompt && !ready_to_review && (
                <p className="settings-hint">
                    <strong>{t.media.generatedFrom}</strong> {image.generationPrompt}
                </p>
            )}

            <FormFeedback error={error} saved={message !== null} savedLabel={message ?? ''} />

            <AiCostConfirmationModal
                open={estimate !== null}
                estimate={estimate}
                busy={busy === 'generating'}
                onClose={() => setEstimate(null)}
                onConfirm={() => void generate()}
            />

            {/* Opened on what is ticked right now, so saving is confirming a
                name rather than doing the selection again. Nothing here spends
                anything: a look is a note about pictures, not a generation. */}
            <LookEditor
                campaignId={campaignId}
                subject={{ entityType, entityKey: entityId }}
                open={savingLook}
                initialEntries={references}
                onClose={() => setSavingLook(false)}
                onSaved={(saved) => { setMessage(saved); setSavingLook(false); }}
            />

        </section>
    );
}

function directiveFor(candidate: ReferenceCandidate, priority: number): ReferenceDirective {
    return {
        id: candidate.id,
        roles: candidate.roles,
        instruction: candidate.instruction,
        priority,
    };
}

function defaultCandidatePriority(candidate: ReferenceCandidate): number {
    if (candidate.scope === 'entity') return 0;
    if (candidate.scope === 'faction') return 1;
    if (candidate.scope === 'campaign') return 2;
    return 3;
}

/**
 * Each tag claimed once, by the earliest picture that claims it.
 *
 * Two pictures of one subject both arrive tagged for identity, because each is
 * catalogued on its own and neither knows about the other — so a gallery of two
 * portraits opened with the subject's face claimed twice, which is the state the
 * tag picker now refuses to let anyone reach by hand.
 *
 * The contract does resolve it (priority decides, earliest wins), so this is not
 * a correctness fix: it is the preselection saying plainly which picture the
 * face comes from instead of leaving it to a tie-break nobody can see.
 *
 * Applied only to the automatic selection. A saved look is somebody's own
 * decision and is restored exactly as it was stored.
 */
export function withoutDuplicateRoles(references: ReferenceDirective[]): ReferenceDirective[] {
    const claimed = new Set<ReferenceRole>();
    const kept: ReferenceDirective[] = [];
    for (const reference of references) {
        const roles = reference.roles.filter((role) => !claimed.has(role));
        // Everything it offered is already covered: preselecting it would spend
        // tokens on a picture that governs nothing. It stays available to tick.
        if (roles.length === 0) continue;
        for (const role of roles) claimed.add(role);
        kept.push({ ...reference, roles });
    }
    return normalizePriorities(kept);
}

function normalizePriorities(references: ReferenceDirective[]): ReferenceDirective[] {
    return references.map((reference, index) => ({ ...reference, priority: index + 1 }));
}

/** One closed set of shot options, with «as it comes» as the empty choice. */
function ShotSelect({
    label,
    value,
    options,
    onChange,
}: {
    label: string;
    value: string;
    options: readonly string[];
    onChange: (value: string | null) => void;
}) {
    const t = useT();
    return (
        <label className="form-field">
            <span>{label}</span>
            <select
                value={value}
                onChange={(event) => onChange(event.currentTarget.value || null)}
            >
                <option value="">{t.media.shotDefault}</option>
                {options.map((option) => (
                    <option key={option} value={option}>
                        {t.media.shotOptions[option] ?? option}
                    </option>
                ))}
            </select>
        </label>
    );
}

const FRAMINGS: Record<'person' | 'place' | 'object', readonly string[]> = {
    person: ['face', 'bust', 'half', 'full', 'sheet'],
    place: ['wide', 'detail', 'sheet'],
    object: ['full', 'detail', 'sheet'],
};
const POSES = ['frontal', 'three_quarter', 'profile', 'back', 'action', 'seated'] as const;
const LIGHTS = ['soft', 'dramatic', 'backlit', 'candlelight', 'daylight', 'night'] as const;
const BACKGROUNDS = ['neutral', 'location', 'dark', 'light'] as const;

const MODE_LABEL = {
    auto: 'modeAuto',
    prompt: 'modePrompt',
    mixed: 'modeMixed',
} as const;

const MODE_HINT = {
    auto: 'modeAutoHint',
    prompt: 'modePromptHint',
    mixed: 'modeMixedHint',
} as const;

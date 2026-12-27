import { useEffect, useState } from 'react';
import { costRange } from '../components/AiCostConfirmationModal';
import { useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '../api/client';
import { actionErrorMessage } from '../api/errors';
import { useAiJob, useMentionOptions, usePendingSceneJob, useScenes } from '../api/hooks';
import { useCampaign } from '../context/CampaignContext';
import type {
    AiJobAccepted,
    CastContribution,
    ImageShot,
    PromptMention,
    Scene,
    SceneEstimate,
} from '../api/types';
import { useLocale, useT } from '../i18n';
import { AiCostConfirmationModal, type AiCostConfirmation } from '../components/AiCostConfirmationModal';
import { AiCostIndicator } from '../components/AiCostIndicator';
import { formatAiMoney } from '../components/aiCostFormatting';
import { jobErrorMessage } from '../aiJobError';
import { ConfirmModal } from '../components/ConfirmModal';
import { Empty, ErrorState, Loading } from '../components/StateViews';
import { FormFeedback } from '../components/FormFeedback';
import { Icon } from '../components/icons';
import { Modal } from '../components/Modal';
import { ImageLightbox } from '../components/ImageLightbox';
import { MentionTextarea } from '../components/MentionTextarea';
import { SearchInput } from '../components/SearchInput';

const SHAPES = ['landscape', 'portrait', 'square'] as const;
const SCENE_FRAMINGS = ['wide', 'detail'] as const;
const LIGHTS = ['soft', 'dramatic', 'backlit', 'candlelight', 'daylight', 'night'] as const;
const BACKGROUNDS = ['neutral', 'location', 'dark', 'light'] as const;

/**
 * The campaign's own pictures: the ones that are of a moment rather than of a
 * subject.
 *
 * A portrait belongs to a sheet and is reached from it. A scene belongs to the
 * campaign — «Remi finds Kishot in the Nosocomio» is not a picture of Remi any
 * more than of the room — so it gets a place of its own in the sidebar rather
 * than being filed on whichever of its subjects happened to be open.
 *
 * Who is in the picture and which looks to use are chosen by typing `@`.
 * Framing, light and background are separate controls, as they are for entity
 * images: hiding them behind place defaults produced daylight in an indoor,
 * blue-lit operating room.
 */
export function ScenesPage() {
    const { campaignId } = useCampaign();
    const t = useT();
    const { locale } = useLocale();
    const queryClient = useQueryClient();

    const [prompt, setPrompt] = useState('');
    const [mentions, setMentions] = useState<PromptMention[]>([]);
    const [shape, setShape] = useState<(typeof SHAPES)[number]>('landscape');
    const [shot, setShot] = useState<ImageShot>({});
    /**
     * Whether this is a moment that really happened.
     *
     * Preselected by whether the description names anybody — a scene with no
     * subjects has nothing to look up — and always overridable: only the person
     * who was at the table knows whether they are recalling or inventing.
     */
    const [fromRecords, setFromRecords] = useState(false);
    /** Set once by the first mention: after that the choice is the person's. */
    const [kindChosen, setKindChosen] = useState(false);
    const [filter, setFilter] = useState('');
    const [jobId, setJobId] = useState<string | null>(null);
    const [estimate, setEstimate] = useState<AiCostConfirmation | null>(null);
    const [cast, setCast] = useState<CastContribution[]>([]);
    const [analyses, setAnalyses] = useState(0);
    const [recordsFound, setRecordsFound] = useState<number | null>(null);
    const [busy, setBusy] = useState<
        'estimating' | 'generating' | 'keeping' | 'discarding' | 'redrawing' | 'correcting' | null
    >(null);
    /**
     * Which button the open cost modal belongs to.
     *
     * The estimate and the confirmation are the same two components either way;
     * what differs is the request behind them — a new scene composed from the
     * form, or this very one asked for again — and a second modal to say so
     * would be a second place for the price to be shown differently.
     */
    const [redrawOf, setRedrawOf] = useState<string | null>(null);
    /**
     * The same thing for a correction, plus the words it is made of.
     *
     * Separate from `redrawOf` rather than a discriminated union of the two: they
     * differ by one field and the only code that reads them is `onConfirm`, which
     * has to ask which one anyway.
     */
    const [refineOf, setRefineOf] = useState<string | null>(null);
    /** Open means the person is writing the correction; the cost comes after. */
    const [correcting, setCorrecting] = useState(false);
    /**
     * Refusing a picture that was just paid for asks first.
     *
     * It used to be one unguarded click, while deleting a months-old scene from
     * the gallery — older, and already paid for long ago — went through a full
     * confirmation. The more destructive of the two had the weaker guard.
     */
    const [discarding, setDiscarding] = useState(false);
    const [correction, setCorrection] = useState('');
    const [error, setError] = useState<string | null>(null);
    const [message, setMessage] = useState<string | null>(null);
    const [zoomed, setZoomed] = useState<{ src: string; alt: string } | null>(null);
    const [deleting, setDeleting] = useState<Scene | null>(null);

    const scenesQuery = useScenes(campaignId);
    const mentionsQuery = useMentionOptions(campaignId);
    const scenes = scenesQuery.data;
    const mentionOptions = mentionsQuery.data;
    const { data: job } = useAiJob(campaignId, jobId);
    const { data: pendingScene } = usePendingSceneJob(campaignId);

    /*
     * Adopt a scene this page did not start.
     *
     * `jobId` is local state, so before this the page only ever knew about a
     * generation started in the current mount: a picture that finished after
     * the tab was closed — or one parked for hours against a busy provider —
     * had nowhere to be accepted from. The bell links here precisely because
     * this is where the decision is taken, and it was leading to a page that
     * showed nothing.
     */
    useEffect(() => {
        if (!jobId && pendingScene) setJobId(pendingScene.id);
    }, [jobId, pendingScene]);

    // A description that names somebody is usually a description of something
    // that happened; one that names nobody has nothing to look up. It is only a
    // default — the select above says which of the two this is.
    useEffect(() => {
        if (kindChosen || mentions.length === 0) return;
        setFromRecords(true);
    }, [kindChosen, mentions.length]);

    const drawing = job?.status === 'queued' || job?.status === 'running';
    const ready = job?.status === 'awaiting_review';
    /**
     * What the reading of the records looked for and could not find.
     *
     * Read off the job's own result, which already carries the whole brief. Typed
     * loosely on purpose: `result` is free-form per job kind, and a scene that was
     * drawn from nobody's records simply has none of this.
     */
    const notRecorded: string[] = Array.isArray(
        (job?.result as { brief?: { notRecorded?: unknown } } | null | undefined)?.brief?.notRecorded,
    )
        ? ((job!.result as { brief: { notRecorded: unknown[] } }).brief.notRecorded
            .filter((line): line is string => typeof line === 'string'))
        : [];
    const base = `/campaigns/${campaignId}/scenes`;

    function draft() {
        // No hand-picked references here. A look belongs to a subject, and a
        // scene names its subjects: writing `@Astrid_Foe_in_pyjamas` is how one
        // reaches this request, which is also the only way it can say *which*
        // of the people in the picture is wearing it.
        return { prompt: prompt.trim(), shape, shot, mentions, references: [], from_records: fromRecords };
    }

    async function askForConfirmation() {
        setBusy('estimating');
        setError(null);
        setMessage(null);
        try {
            const quote = await apiFetch<SceneEstimate>(`${base}/estimate`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(draft()),
            });
            setCast(quote.cast ?? []);
            setAnalyses(quote.appearance_analyses ?? 0);
            setRecordsFound(fromRecords ? quote.records_found ?? 0 : null);
            setEstimate({
                action: t.scenes.generate,
                busyLabel: t.media.generating,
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

    async function generate() {
        setBusy('generating');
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
        } finally {
            setBusy(null);
        }
    }

    async function keep() {
        if (!jobId) return;
        setBusy('keeping');
        try {
            await apiFetch(`${base}/${jobId}/keep`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                // The job's own description when the form is empty, which is
                // every scene adopted rather than started here: the picture
                // would otherwise be filed untitled by the page that found it.
                body: JSON.stringify({ title: (prompt.trim() || job?.prompt || '').slice(0, 160) }),
            });
            await queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'scenes'] });
            // Otherwise the adopt-on-mount effect picks this same job straight
            // back up from a stale list, the moment it is cleared below.
            await queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'scene-pending'] });
            setJobId(null);
            setCast([]);
            setMessage(t.scenes.kept);
        } catch (reason) {
            setError(actionErrorMessage(reason, t));
        } finally {
            setBusy(null);
        }
    }

    /**
     * Refuses the picture, and hands the description back.
     *
     * The state goes first and the network second, the shape the portrait panel
     * already uses (`EntityImageGenerator.tsx`): behind the two awaits the page
     * held the refused picture on screen with nothing disabled and nothing said,
     * which is indistinguishable from a dead button — and it was reported as one.
     *
     * The description returns to the composer because refusing a scene is almost
     * always the first half of asking for a better one, and a page that adopted
     * the job rather than starting it never had those words in the first place.
     * Only the text is restored: the `@names` are re-read from it by the textarea
     * itself, which is what makes this one line rather than a second round trip.
     */
    async function discard() {
        if (!jobId) return;
        const id = jobId;
        setBusy('discarding');
        setError(null);
        setMessage(null);
        try {
            await apiFetch(`${base}/${id}/draft`, { method: 'DELETE' });
            await queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'scene-pending'] });
            await queryClient.invalidateQueries({ queryKey: ['me', 'ai-jobs'] });
            if (job?.prompt) setPrompt(job.prompt);
            setJobId(null);
            setCast([]);
            setDiscarding(false);
            setMessage(t.scenes.discarded);
        } catch (reason) {
            setError(actionErrorMessage(reason, t));
        } finally {
            setBusy(null);
        }
    }

    /** What asking for this same scene again would cost, before asking. */
    async function askForRedraw() {
        if (!jobId) return;
        setBusy('estimating');
        setError(null);
        setMessage(null);
        try {
            const quote = await apiFetch<SceneEstimate>(`${base}/${jobId}/redraw/estimate`, {
                method: 'POST',
            });
            setCast(quote.cast ?? []);
            setAnalyses(0);
            setRecordsFound(null);
            setRedrawOf(jobId);
            setEstimate({
                action: t.scenes.redraw,
                busyLabel: t.scenes.redrawing,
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

    /**
     * The same request again: the server clones what was frozen in the job, so
     * the description, the cast and the reading of the records travel across
     * untouched and only the model's answer is new.
     */
    async function redraw() {
        if (!redrawOf) return;
        setBusy('redrawing');
        try {
            const accepted = await apiFetch<AiJobAccepted>(`${base}/${redrawOf}/redraw`, {
                method: 'POST',
            });
            setJobId(accepted.job_id);
            setRedrawOf(null);
            setEstimate(null);
            await queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'scene-pending'] });
        } catch (reason) {
            setError(actionErrorMessage(reason, t));
        } finally {
            setBusy(null);
        }
    }

    /**
     * What correcting this picture would cost, before asking for it.
     *
     * The description stays where it is: unlike a refusal, a correction keeps the
     * scene, so there is nothing to hand back to the composer.
     */
    async function askForCorrection() {
        if (!jobId || !correction.trim()) return;
        setBusy('estimating');
        setError(null);
        setMessage(null);
        try {
            const quote = await apiFetch<SceneEstimate>(`${base}/${jobId}/refine/estimate`, {
                method: 'POST',
            });
            setCast(quote.cast ?? []);
            setAnalyses(0);
            setRecordsFound(null);
            setCorrecting(false);
            setRefineOf(jobId);
            setEstimate({
                action: t.scenes.correct,
                busyLabel: t.scenes.correcting,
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

    /**
     * This picture again, with one thing changed.
     *
     * The server keeps the drawn bytes as a one-time reference and sends them back
     * as the only input, so what returns is this composition corrected rather than
     * the same request answered a second time.
     */
    async function refine() {
        if (!refineOf) return;
        setBusy('correcting');
        try {
            const accepted = await apiFetch<AiJobAccepted>(`${base}/${refineOf}/refine`, {
                method: 'POST',
                body: JSON.stringify({ correction: correction.trim() }),
            });
            setJobId(accepted.job_id);
            setRefineOf(null);
            setCorrection('');
            setEstimate(null);
            await queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'scene-pending'] });
        } catch (reason) {
            setError(actionErrorMessage(reason, t));
        } finally {
            setBusy(null);
        }
    }

    async function remove(scene: Scene) {
        setDeleting(null);
        try {
            await apiFetch(`${base}/${scene.id}`, { method: 'DELETE' });
            await queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'scenes'] });
        } catch (reason) {
            setError(actionErrorMessage(reason, t));
        }
    }

    const needle = filter.trim().toLowerCase();
    const shown = (scenes ?? []).filter((scene) => !needle
        || (scene.title ?? '').toLowerCase().includes(needle)
        || (scene.prompt ?? '').toLowerCase().includes(needle)
        || scene.subjects.some((subject) => subject.name.toLowerCase().includes(needle)));
    const mentionRegisterUnavailable = mentionsQuery.isError && !mentionOptions;
    const promptNeedsMentionRegister = mentionRegisterUnavailable && /@[^\s@]+/u.test(prompt);
    const previewSrc = job ? `/api/v1${base}/${encodeURIComponent(job.id)}/preview` : '';

    return (
        <section className="scenes-page">
            <h1>{t.scenes.title}</h1>
            <p className="settings-hint">{t.scenes.intro}</p>

            <section className="scenes-composer">
                <label>
                    <span>{t.scenes.promptLabel}</span>
                    <MentionTextarea
                        value={prompt}
                        onChange={(next) => { setPrompt(next); setMessage(null); }}
                        mentions={mentions}
                        onMentionsChange={setMentions}
                        options={mentionOptions ?? []}
                        rows={3}
                        maxLength={1000}
                        disabled={busy !== null || drawing}
                        placeholder={t.scenes.promptPlaceholder}
                    />
                </label>

                {mentionRegisterUnavailable && (
                    <div className="scenes-inline-error" role="alert">
                        <span>{t.scenes.mentionsLoadError}</span>
                        <button
                            type="button"
                            disabled={mentionsQuery.isFetching}
                            onClick={() => void mentionsQuery.refetch()}
                        >
                            {mentionsQuery.isFetching ? t.common.loading : t.common.retry}
                        </button>
                    </div>
                )}

                <div className="scenes-composer__controls">
                    <label>
                        <span>{t.scenes.kind}</span>
                        <select
                            value={fromRecords ? 'happened' : 'invented'}
                            disabled={busy !== null || drawing}
                            onChange={(event) => {
                                setFromRecords(event.currentTarget.value === 'happened');
                                setKindChosen(true);
                                setRecordsFound(null);
                            }}
                        >
                            <option value="invented">{t.scenes.invented}</option>
                            <option value="happened">{t.scenes.happened}</option>
                        </select>
                        {/* The effect above flips this the instant a first @mention
                            appears, silently — this is the one visible sign it
                            happened, until the reader picks a value themselves. */}
                        {fromRecords && !kindChosen && (
                            <span className="settings-hint">{t.scenes.happenedAutoHint}</span>
                        )}
                    </label>
                    <label>
                        <span>{t.scenes.shape}</span>
                        <select
                            value={shape}
                            disabled={busy !== null || drawing}
                            onChange={(event) => setShape(event.currentTarget.value as typeof shape)}
                        >
                            {SHAPES.map((option) => (
                                <option key={option} value={option}>{t.scenes.shapes[option]}</option>
                            ))}
                        </select>
                    </label>
                </div>

                <details className="scenes-direction">
                    <summary>
                        <span>{t.media.shot}</span>
                        <small>{shotSummary(shot, t.media.shotOptions, t.media.shotDefault)}</small>
                    </summary>
                    <fieldset className="entity-image-generator__shot">
                        <legend className="visually-hidden">{t.media.shot}</legend>
                        <div className="entity-image-generator__shot-grid">
                            <SceneShotSelect
                                label={t.media.framing}
                                value={shot.framing ?? ''}
                                options={SCENE_FRAMINGS}
                                disabled={busy !== null || drawing}
                                onChange={(value) => setShot((current) => ({ ...current, framing: value as never }))}
                            />
                            <SceneShotSelect
                                label={t.media.light}
                                value={shot.light ?? ''}
                                options={LIGHTS}
                                disabled={busy !== null || drawing}
                                onChange={(value) => setShot((current) => ({ ...current, light: value as never }))}
                            />
                            <SceneShotSelect
                                label={t.media.background}
                                value={shot.background ?? ''}
                                options={BACKGROUNDS}
                                disabled={busy !== null || drawing}
                                onChange={(value) => setShot((current) => ({ ...current, background: value as never }))}
                            />
                        </div>
                    </fieldset>
                </details>

                {estimate === null && recordsFound !== null && (
                    <p className="settings-hint">
                        {recordsFound > 0 ? t.scenes.recordsFound(recordsFound) : t.scenes.recordsEmpty}
                    </p>
                )}

                {estimate === null && cast.length > 0 && <SceneCast cast={cast} analyses={analyses} />}

                {!ready && (
                    <span className="entity-image-generator__actions">
                        <button
                            type="button"
                            className="arcane-button"
                            disabled={busy !== null || drawing || prompt.trim() === '' || promptNeedsMentionRegister}
                            onClick={() => void askForConfirmation()}
                        >
                            <Icon name="sparkles" />
                            {drawing || busy === 'generating'
                                ? t.media.generating
                                : busy === 'estimating' ? t.aiCost.loadingEstimate : t.scenes.generate}
                        </button>
                        <AiCostIndicator
                            label={t.aiCost.indicatorLabel}
                            description={t.aiCost.indicatorDescription}
                        />
                    </span>
                )}

                {drawing && <p className="settings-hint" role="status">{t.media.drawingInBackground}</p>}

                {/*
                  * A job that failed used to render as nothing at all.
                  *
                  * `drawing` is queued|running and `ready` is awaiting_review, so
                  * `failed` and `expired` made both false and the composer simply
                  * reappeared — after the provider had been called and, quite
                  * possibly, charged. `jobInterrupted` says exactly that and was
                  * written for this case; only the portrait panel showed it.
                  */}
                {(job?.status === 'failed' || job?.status === 'expired') && (
                    <p className="form-error" role="alert">
                        {job.error_kind === 'interrupted'
                            ? t.media.jobInterrupted
                            : jobErrorMessage(job, t)}
                    </p>
                )}

                {ready && job && (
                    <div className="scenes-preview">
                        <button
                            type="button"
                            className="scenes-preview__image"
                            aria-label={`${t.media.enlarge}: ${t.media.preview}`}
                            onClick={() => setZoomed({ src: previewSrc, alt: t.media.preview })}
                        >
                            <img src={previewSrc} alt={t.media.preview} />
                            <span className="ai-badge" title={t.media.aiBadgeTitle}>{t.media.aiBadge}</span>
                        </button>
                        {/*
                          * Everything that is true about the picture, in one group.
                          *
                          * These three used to be siblings of the buttons in a plain
                          * block: `.settings-hint` zeroes its own margins and nothing
                          * here set a gap, so the instruction, the receipt and the
                          * decision all touched. Grouping them is what lets the space
                          * before the buttons mean «now choose».
                          */}
                        <div className="scenes-preview__facts">
                            <p className="settings-hint">{t.scenes.reviewHint}</p>
                            {/*
                              * And what it actually cost, which the hint above has
                              * always implied and never said. The job carries the
                              * figure, the provider and the model; the portrait panel
                              * shows all three and this one showed none — the single
                              * place the BYOK promise went quiet.
                              *
                              * A footnote to the line above rather than its equal:
                              * both were muted body text, so the receipt read as a
                              * second instruction.
                              */}
                            <p className="scenes-preview__receipt">
                                {job.provider && job.model && (
                                    <>{t.media.generatedWith(job.provider, job.model)}{' · '}</>
                                )}
                                {job.cost_usd === null
                                    ? t.media.costUnknown
                                    : t.media.actualCost(formatAiMoney(
                                        job.cost_eur ?? job.cost_usd,
                                        job.cost_eur === null ? 'USD' : 'EUR',
                                        locale,
                                    ))}
                            </p>
                            {/*
                              * What the records were asked for and did not hold.
                              *
                              * Already on the wire — the job carries its whole result —
                              * and never shown, which cost a scene: the reading had
                              * written that the moment happened somewhere other than the
                              * place the description named, and nobody could read it.
                              */}
                            {notRecorded.length > 0 && (
                                <div className="settings-hint scenes-preview__missing">
                                    <strong>{t.profile.notRecorded}</strong>
                                    <ul>
                                        {notRecorded.map((line) => <li key={line}>{line}</li>)}
                                    </ul>
                                </div>
                            )}
                        </div>
                        {/*
                          * Two kinds of decision, which a flat pile of four buttons
                          * said nowhere.
                          *
                          * Keeping and discarding cost nothing and end the job; the
                          * pair below buys another picture and carries the cost
                          * indicator every paid action in this app carries. The two
                          * used to be separated by nothing at all — two `row-actions`
                          * with no space between them — and told apart only by a
                          * sparkle glyph the free composer button also wears.
                          */}
                        <div className="scenes-preview__decisions">
                            <div className="scenes-preview__settle">
                                <button
                                    type="button"
                                    className="arcane-button"
                                    disabled={busy !== null}
                                    onClick={() => void keep()}
                                >
                                    {busy === 'keeping' ? t.media.keeping : t.media.keep}
                                </button>
                                <button
                                    type="button"
                                    className="danger-button"
                                    disabled={busy !== null}
                                    onClick={() => { setError(null); setDiscarding(true); }}
                                >
                                    {t.media.discard}
                                </button>
                            </div>
                            {/*
                              * The two that buy another picture, under a rule and a
                              * label that says so once instead of two sparkle glyphs
                              * hoping to.
                              */}
                            <div className="scenes-preview__again">
                                <span className="scenes-preview__again-label">
                                    {t.scenes.tryAgain}
                                    <AiCostIndicator
                                        label={t.aiCost.indicatorLabel}
                                        description={t.aiCost.indicatorDescription}
                                    />
                                </span>
                                <div className="scenes-preview__again-buttons">
                                    <button
                                        type="button"
                                        disabled={busy !== null}
                                        onClick={() => { setCorrection(''); setError(null); setCorrecting(true); }}
                                    >
                                        <Icon name="sparkles" />
                                        {t.scenes.correct}
                                    </button>
                                    <button
                                        type="button"
                                        disabled={busy !== null}
                                        onClick={() => void askForRedraw()}
                                    >
                                        <Icon name="sparkles" />
                                        {t.scenes.redraw}
                                    </button>
                                </div>
                            </div>
                        </div>
                    </div>
                )}

                <FormFeedback error={error} saved={message !== null} savedLabel={message ?? ''} />
            </section>

            <h2>{t.scenes.gallery}</h2>
            <SearchInput value={filter} onChange={setFilter} label={t.common.search} />

            {scenesQuery.isError && scenes && (
                <div className="scenes-inline-error" role="alert">
                    <span>{t.scenes.galleryLoadError}</span>
                    <button
                        type="button"
                        disabled={scenesQuery.isFetching}
                        onClick={() => void scenesQuery.refetch()}
                    >
                        {scenesQuery.isFetching ? t.common.loading : t.common.retry}
                    </button>
                </div>
            )}

            {/*
              * Two different nothings, which used to be one.
              *
              * `shown` is the filtered list, so typing a word that matches nothing
              * answered «Ancora nessuna scena. Descrivine una qui sopra.» — false,
              * and it hid the fact that the gallery is full.
              */}
            {scenesQuery.isError && !scenes ? (
                <div className="scenes-query-error">
                    <ErrorState
                        error={scenesQuery.error}
                        message={t.scenes.galleryLoadError}
                        onRetry={() => void scenesQuery.refetch()}
                    />
                </div>
            ) : scenesQuery.isLoading ? <Loading /> : shown.length === 0 ? (
                <Empty message={(scenes ?? []).length === 0 ? t.scenes.empty : t.scenes.noMatches} />
            ) : (
                <ul className="scenes-grid">
                    {shown.map((scene) => (
                        <li key={scene.id}>
                            {/*
                              * The name is on the button, not on the image.
                              *
                              * `alt={scene.title ?? ''}` left an untitled scene's
                              * button holding one image with an empty alt and
                              * nothing else — a control with no accessible name at
                              * all — while the words «Scena senza titolo» sat in
                              * the sibling div below it, outside the button.
                              */}
                            <button
                                type="button"
                                className="scenes-grid__image"
                                aria-label={`${t.media.enlarge}: ${scene.title || t.scenes.untitled}`}
                                onClick={() => setZoomed({
                                    src: scene.imageUrl,
                                    alt: scene.title || t.scenes.untitled,
                                })}
                            >
                                <img src={scene.imageUrl} alt={scene.title || t.scenes.untitled} loading="lazy" />
                                <span className="ai-badge" title={t.media.aiBadgeTitle}>{t.media.aiBadge}</span>
                            </button>
                            <div className="scenes-grid__meta">
                                <strong>{scene.title || t.scenes.untitled}</strong>
                                {scene.prompt && scene.prompt !== scene.title && (
                                    <p className="scenes-grid__prompt">{scene.prompt}</p>
                                )}
                                <span className="card-meta">
                                    {new Date(scene.created_at).toLocaleDateString(locale)}
                                    {/* A page held in a browser across a
                                        deploy has scenes from before this
                                        existed: a gallery must not go white
                                        over a missing list. */}
                                    {(scene.record_sessions ?? []).length > 0
                                        && ` · ${t.scenes.fromSessions(scene.record_sessions.join(', '))}`}
                                </span>
                                {/* Who it shows, as the description named them. Nothing
                                    is inferred from the picture: a link nobody made is a
                                    link nobody can explain. */}
                                <div className="scenes-grid__subjects">
                                    {scene.subjects.map((subject) => (
                                        <span
                                            key={`${subject.entity_type}:${subject.entity_key}`}
                                            className={`mention-chip mention-chip--${subject.entity_type}`}
                                        >
                                            {/* Kind and name both in the chip's own text, not just its
                                                tint: `SceneCast` a few hundred lines down already gets
                                                this right for the same concept, this one didn't. */}
                                            {t.media.mentionKind[subject.entity_type]} · {subject.name}
                                        </span>
                                    ))}
                                </div>
                                <button
                                    type="button"
                                    className="icon-button icon-button--danger"
                                    aria-label={`${t.media.remove} ${scene.title || t.scenes.untitled}`}
                                    onClick={() => setDeleting(scene)}
                                >
                                    <Icon name="trash" />
                                </button>
                            </div>
                        </li>
                    ))}
                </ul>
            )}

            <ImageLightbox
                src={zoomed?.src ?? ''}
                alt={zoomed?.alt ?? ''}
                open={zoomed !== null}
                onClose={() => setZoomed(null)}
            />

            <ConfirmModal
                open={discarding}
                title={t.scenes.discardTitle}
                question={t.scenes.discardMessage}
                busy={busy === 'discarding'}
                error={discarding ? error : null}
                confirmLabel={t.media.discard}
                busyLabel={t.media.discard}
                onClose={() => setDiscarding(false)}
                onConfirm={() => void discard()}
            />

            <ConfirmModal
                open={deleting !== null}
                title={t.scenes.deleteTitle}
                question={t.scenes.deleteMessage}
                busy={false}
                confirmLabel={t.media.remove}
                busyLabel={t.media.remove}
                onClose={() => setDeleting(null)}
                onConfirm={() => { if (deleting) void remove(deleting); }}
            />

            {/*
              * The dialog had no heading of its own: the title existed only as
              * the `aria-label`, so a sighted reader got an unlabelled box with a
              * hint in it. The rest followed the shape every other dialog in the
              * app already uses — `h2`, subtitle, `modal-actions` with the way
              * out on the left — instead of `row-actions`, which is a
              * table-cell helper and styled none of these buttons.
              */}
            <Modal
                open={correcting}
                onClose={() => setCorrecting(false)}
                title={t.scenes.correctTitle}
            >
                <h2>{t.scenes.correctTitle}</h2>
                <p className="modal__subtitle">{t.scenes.correctHint}</p>
                <label className="scenes-correction">
                    <span>{t.scenes.correctLabel}</span>
                    <textarea
                        value={correction}
                        rows={4}
                        maxLength={500}
                        autoFocus
                        placeholder={t.scenes.correctPlaceholder}
                        onChange={(event) => setCorrection(event.currentTarget.value)}
                    />
                </label>
                {/* The failure belongs where the request was made. It used to be
                    written to the page behind the scrim, so a refused correction
                    looked like nothing happening at all. */}
                {error && <p role="alert" className="form-error">{error}</p>}
                <div className="modal-actions">
                    <AiCostIndicator
                        label={t.aiCost.indicatorLabel}
                        description={t.aiCost.indicatorDescription}
                    />
                    <button type="button" onClick={() => setCorrecting(false)} disabled={busy !== null}>
                        {t.common.close}
                    </button>
                    <button
                        type="button"
                        className="arcane-button"
                        disabled={busy !== null || correction.trim() === ''}
                        onClick={() => void askForCorrection()}
                    >
                        {busy === 'estimating' ? t.aiCost.loadingEstimate : t.scenes.correct}
                    </button>
                </div>
            </Modal>

            <AiCostConfirmationModal
                open={estimate !== null}
                estimate={estimate}
                busy={busy === 'generating' || busy === 'redrawing' || busy === 'correcting'}
                context={!redrawOf && !refineOf ? (
                    <SceneEstimateContext
                        prompt={prompt.trim()}
                        fromRecords={fromRecords}
                        shape={shape}
                        shot={shot}
                        recordsFound={recordsFound}
                        cast={cast}
                        analyses={analyses}
                    />
                ) : undefined}
                onClose={() => { setEstimate(null); setRedrawOf(null); setRefineOf(null); }}
                onConfirm={() => void (refineOf ? refine() : redrawOf ? redraw() : generate())}
            />
        </section>
    );
}

function shotSummary(
    shot: ImageShot,
    labels: Record<string, string>,
    fallback: string,
) {
    const selected = [shot.framing, shot.light, shot.background]
        .flatMap((value) => value ? [labels[value] ?? value] : []);
    return selected.length > 0 ? selected.join(' · ') : fallback;
}

function SceneCast({ cast, analyses }: { cast: CastContribution[]; analyses: number }) {
    const t = useT();
    return (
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
            {analyses > 0 && <p className="settings-hint">{t.media.castAnalyses(analyses)}</p>}
        </div>
    );
}

function SceneEstimateContext({
    prompt,
    fromRecords,
    shape,
    shot,
    recordsFound,
    cast,
    analyses,
}: {
    prompt: string;
    fromRecords: boolean;
    shape: (typeof SHAPES)[number];
    shot: ImageShot;
    recordsFound: number | null;
    cast: CastContribution[];
    analyses: number;
}) {
    const t = useT();
    return (
        <section className="scene-contract" aria-label={t.scenes.generate}>
            <p className="scene-contract__prompt">{prompt}</p>
            <dl>
                <div>
                    <dt>{t.scenes.kind}</dt>
                    <dd>{fromRecords ? t.scenes.happened : t.scenes.invented}</dd>
                </div>
                <div>
                    <dt>{t.scenes.shape}</dt>
                    <dd>{t.scenes.shapes[shape]}</dd>
                </div>
                <div>
                    <dt>{t.media.shot}</dt>
                    <dd>{shotSummary(shot, t.media.shotOptions, t.media.shotDefault)}</dd>
                </div>
            </dl>
            {recordsFound !== null && (
                <p className={recordsFound > 0 ? 'scene-contract__evidence' : 'scene-contract__evidence scene-contract__evidence--missing'}>
                    {recordsFound > 0 ? t.scenes.recordsFound(recordsFound) : t.scenes.recordsEmpty}
                </p>
            )}
            {cast.length > 0 && <SceneCast cast={cast} analyses={analyses} />}
        </section>
    );
}

function SceneShotSelect({
    label,
    value,
    options,
    disabled,
    onChange,
}: {
    label: string;
    value: string;
    options: readonly string[];
    disabled: boolean;
    onChange: (value: string | null) => void;
}) {
    const t = useT();
    return (
        <label className="form-field">
            <span>{label}</span>
            <select
                value={value}
                disabled={disabled}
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

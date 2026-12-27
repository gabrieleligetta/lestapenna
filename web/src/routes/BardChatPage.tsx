import { useEffect, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import {
    useAiJob,
    useAskActions,
    useAskConversation,
    useAskConversations,
    useAskEstimate,
    useCampaignPermissions,
} from '../api/hooks';
import type { AskConversation, AskEstimate, AskMessage } from '../api/types';
import { useLocale, useT } from '../i18n';
import { formatAiMoney } from '../components/aiCostFormatting';
import { ConfirmModal } from '../components/ConfirmModal';
import { Empty, ErrorState, Loading } from '../components/StateViews';
import { Icon } from '../components/icons';
import { AiCostIndicator } from '../components/AiCostIndicator';
import './bardChat.css';
import { FormFeedback } from '../components/FormFeedback';
import { jobErrorMessage } from '../aiJobError';


/**
 * The chat with the Bardo.
 *
 * The answers are not chat bubbles but full-width prose: the Bardo narrates the
 * campaign, and treating its text as an instant message would make it
 * indistinguishable from any other assistant.
 *
 * The cost context is always visible beside the composer, with the same coins
 * indicator used by other paid actions in the app.
 */
export function BardChatPage() {
    const { campaignId = '' } = useParams();
    const t = useT();
    const { locale } = useLocale();
    const { canWrite } = useCampaignPermissions(campaignId);

    const [activeId, setActiveId] = useState<number | null>(null);
    const [question, setQuestion] = useState('');
    const [conversationSearch, setConversationSearch] = useState('');
    const [renamingId, setRenamingId] = useState<number | null>(null);
    const [renameDraft, setRenameDraft] = useState('');
    const [pendingDelete, setPendingDelete] = useState<AskConversation | null>(null);
    /** The question in flight, shown immediately: waiting for an answer is long. */
    const [inFlight, setInFlight] = useState<string | null>(null);
    /**
     * The job writing the answer.
     *
     * The exchange is queued like every other paid action, so the page follows a
     * row rather than an open connection: closing the tab no longer loses the
     * question, and a provider that is away is waited out instead of failing.
     */
    const [jobId, setJobId] = useState<string | null>(null);

    const conversations = useAskConversations(campaignId);
    const conversation = useAskConversation(campaignId, activeId);
    const estimate = useAskEstimate(campaignId);
    const actions = useAskActions(campaignId);
    const job = useAiJob(campaignId, jobId);
    const queryClient = useQueryClient();
    // Where the bell lands when it announces an answer.
    const [search, setSearch] = useSearchParams();

    const threadRef = useRef<HTMLDivElement>(null);
    const previousThread = useRef<number | null>(null);
    const followThread = useRef(true);
    const items = conversations.data?.items ?? [];
    const shownItems = items.filter((item) =>
        (item.title || t.bard.untitled).toLocaleLowerCase(locale)
            .includes(conversationSearch.trim().toLocaleLowerCase(locale)));
    const active = items.find((c) => c.id === activeId) ?? null;
    const messages = conversation.data?.messages ?? [];

    // The answer is written outside this page, so this is where it is noticed:
    // reload the thread when the job ends, and give the question back to the
    // composer when it could not be answered at all.
    const jobStatus = job.data?.status;
    const jobFailed = jobStatus === 'failed';
    useEffect(() => {
        if (!jobId || !jobStatus) return;
        if (jobStatus === 'succeeded') {
            setInFlight(null);
            setJobId(null);
            void queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'ask'] });
            return;
        }
        if (jobStatus === 'failed' || jobStatus === 'expired' || jobStatus === 'discarded' || jobStatus === 'cancelled') {
            setJobId(null);
            setInFlight((pending) => {
                if (pending) setQuestion(pending);
                return null;
            });
        }
    }, [campaignId, jobId, jobStatus, queryClient]);

    // A conversation named in the URL wins: it is how a notification reopens
    // the thread its answer belongs to.
    const requested = Number(search.get('conversation'));
    useEffect(() => {
        if (!Number.isInteger(requested) || requested <= 0) return;
        setActiveId(requested);
        search.delete('conversation');
        setSearch(search, { replace: true });
    }, [requested, search, setSearch]);

    // We land on the most recent conversation rather than on an empty panel
    // that forces an extra click. It depends on the id and not on the array:
    // `items` is recreated on every render and would re-run the effect each time.
    const mostRecentId = items[0]?.id ?? null;
    useEffect(() => {
        if (activeId === null && mostRecentId !== null) setActiveId(mostRecentId);
    }, [activeId, mostRecentId]);

    useEffect(() => {
        const thread = threadRef.current;
        if (!thread) return;
        if (previousThread.current !== activeId) {
            previousThread.current = activeId;
            followThread.current = true;
        }
        if (!followThread.current) return;
        // `scrollTo` does not exist everywhere (jsdom included): the position is
        // what matters, the smoothness is a bonus.
        if (typeof thread.scrollTo === 'function') {
            thread.scrollTo({ top: thread.scrollHeight, behavior: 'smooth' });
        } else {
            thread.scrollTop = thread.scrollHeight;
        }
    }, [activeId, messages.length, inFlight]);

    const readOnly = active !== null && !active.owned;
    // `inFlight` and not `actions.busy`: the POST returns as soon as the
    // question is queued, and the composer must stay shut until the answer
    // exists — one exchange at a time is a rule of the conversation, and the
    // server enforces it with a 409 either way.
    const canSend = canWrite && !!estimate.data && !readOnly && !actions.busy && inFlight === null
        && question.trim().length > 0;

    async function send() {
        const text = question.trim();
        if (!text) return;

        let conversationId = activeId;
        if (conversationId === null) {
            const created = await actions.createConversation();
            if (!created) return;
            conversationId = created.id;
            setActiveId(created.id);
        }

        setQuestion('');
        setInFlight(text);
        const accepted = await actions.ask(conversationId, text);
        // Not accepted at all — an empty question, somebody else's thread, one
        // already being answered: give it back to the composer, do not lose it.
        if (!accepted) {
            setInFlight(null);
            setQuestion(text);
            return;
        }
        setJobId(accepted.job_id);
    }

    async function startConversation() {
        const created = await actions.createConversation();
        if (created) {
            setActiveId(created.id);
            setQuestion('');
        }
    }

    if (conversations.isLoading) return <Loading />;
    if (conversations.isError && !conversations.data) return <ErrorState error={conversations.error} />;

    return (
        <div className="bard-page">
            {/* The same header every other campaign page uses: the Bardo had a
                bare heading and read as a page from another app. */}
            <header className="entity-page-header">
                <span className="entity-page-header__icon" aria-hidden="true">
                    <Icon name="sparkles" />
                </span>
                <div>
                    <h1>{t.bard.title}</h1>
                    <p>{t.bard.intro}</p>
                </div>
            </header>

            <div className="bard-layout">
                <aside className="bard-rail" aria-label={t.bard.conversations}>
                    <button
                        type="button"
                        className="primary bard-rail__new"
                        onClick={startConversation}
                        disabled={!canWrite || actions.busy}
                    >
                        {t.bard.newConversation}
                    </button>

                    {items.length > 0 && (
                        <input
                            type="search"
                            className="bard-rail__search"
                            aria-label={t.bard.searchConversations}
                            placeholder={t.bard.searchConversations}
                            value={conversationSearch}
                            onChange={(event) => setConversationSearch(event.target.value)}
                        />
                    )}

                    {items.length === 0 ? (
                        <Empty message={t.bard.noConversations} />
                    ) : shownItems.length === 0 ? (
                        <Empty
                            message={t.common.noResults}
                            action={<button type="button" onClick={() => setConversationSearch('')}>{t.common.clearFilters}</button>}
                        />
                    ) : (
                        <ul className="bard-rail__list">
                            {shownItems.map((item) => (
                                <li key={item.id}>
                                    <button
                                        type="button"
                                        className={`bard-rail__item${item.id === activeId ? ' is-active' : ''}`}
                                        onClick={() => setActiveId(item.id)}
                                        aria-current={item.id === activeId}
                                        title={item.title || t.bard.untitled}
                                    >
                                        <span className="bard-rail__title">{item.title || t.bard.untitled}</span>
                                        <span className="bard-rail__meta">
                                            {new Date(item.updated_at).toLocaleDateString(locale)}
                                            {item.shared && (
                                                <span className="bard-rail__badge">
                                                    {item.owned ? t.bard.sharedBadge : t.bard.sharedByOther}
                                                </span>
                                            )}
                                        </span>
                                    </button>
                                </li>
                            ))}
                        </ul>
                    )}
                </aside>

                <section className="bard-thread-panel" aria-label={active?.title || t.bard.title}>
                    {active && active.owned && (
                        <div className="bard-thread-panel__actions">
                            {renamingId === active.id ? (
                                <form
                                    className="bard-rename"
                                    onSubmit={async (event) => {
                                        event.preventDefault();
                                        const title = renameDraft.trim();
                                        if (title) await actions.rename(active.id, title);
                                        setRenamingId(null);
                                    }}
                                >
                                    <label className="visually-hidden" htmlFor="bard-rename-input">
                                        {t.bard.renameLabel}
                                    </label>
                                    <input
                                        id="bard-rename-input"
                                        value={renameDraft}
                                        maxLength={120}
                                        onChange={(event) => setRenameDraft(event.target.value)}
                                        autoFocus
                                    />
                                    <button type="submit" className="primary" disabled={actions.busy}>
                                        {t.bard.confirmRename}
                                    </button>
                                    <button type="button" onClick={() => setRenamingId(null)} disabled={actions.busy}>
                                        {t.common.close}
                                    </button>
                                </form>
                            ) : (
                                <>
                                    <h2 className="bard-thread-panel__title">{active.title || t.bard.untitled}</h2>
                                    <div className="bard-thread-panel__buttons">
                                        <button
                                            type="button"
                                            onClick={() => {
                                                setRenameDraft(active.title);
                                                setRenamingId(active.id);
                                            }}
                                        >
                                            {t.bard.rename}
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => actions.setShared(active.id, !active.shared)}
                                            disabled={actions.busy}
                                        >
                                            {active.shared ? t.bard.unshare : t.bard.share}
                                        </button>
                                    </div>
                                    <button
                                        type="button"
                                        className="danger-button bard-thread-panel__delete"
                                        onClick={() => setPendingDelete(active)}
                                    >
                                        {t.bard.deleteConversation}
                                    </button>
                                </>
                            )}
                        </div>
                    )}

                    <div
                        className="bard-thread"
                        ref={threadRef}
                        onScroll={(event) => {
                            const node = event.currentTarget;
                            followThread.current = node.scrollHeight - node.scrollTop - node.clientHeight < 64;
                        }}
                    >
                        {active === null ? (
                            <Empty message={t.bard.selectConversation} />
                        ) : messages.length === 0 && inFlight === null ? (
                            <Empty message={t.bard.emptyThread} />
                        ) : (
                            <>
                                {messages.map((message) => (
                                    <Exchange key={message.id} message={message} you={t.bard.you} />
                                ))}
                                {inFlight !== null && (
                                    <>
                                        <article className="bard-question">
                                            <p className="bard-question__who">{t.bard.you}</p>
                                            <p className="bard-question__text">{inFlight}</p>
                                        </article>
                                        <p className="bard-thinking" role="status">
                                            <Icon name="sparkles" />
                                            {/* Queued again after nobody
                                                answered: the wait is not a
                                                failure, and saying so is the
                                                difference between patience and
                                                pressing send twice. */}
                                            {job.data && job.data.status === 'queued' && job.data.attempts > 0
                                                ? t.aiJobs.retrying(job.data.attempts)
                                                : t.bard.thinking}
                                        </p>
                                    </>
                                )}
                            </>
                        )}
                    </div>

                    {readOnly ? (
                        <p className="bard-readonly">{t.bard.readOnly}</p>
                    ) : (
                        <form
                            className="bard-composer"
                            onSubmit={(event) => {
                                event.preventDefault();
                                if (canSend) void send();
                            }}
                        >
                            <label className="visually-hidden" htmlFor="bard-question">
                                {t.bard.placeholder}
                            </label>
                            <textarea
                                id="bard-question"
                                value={question}
                                placeholder={t.bard.placeholder}
                                maxLength={2000}
                                rows={3}
                                disabled={!canWrite || actions.busy}
                                onChange={(event) => setQuestion(event.target.value)}
                                onKeyDown={(event) => {
                                    // Enter sends, Shift+Enter is a line break: it is the
                                    // gesture a chat is expected to have.
                                    if (event.key === 'Enter' && !event.shiftKey) {
                                        event.preventDefault();
                                        if (canSend) void send();
                                    }
                                }}
                            />
                            <p className="settings-hint">{t.bard.aiDisclosure}</p>

                            <div className="bard-cost">
                                <CostLine estimate={estimate.data} />
                                {estimate.isError && (
                                    <button type="button" onClick={() => void estimate.refetch()}>{t.common.retry}</button>
                                )}
                                <span className="ai-cost-action bard-cost__action">
                                    <button type="submit" className="primary bard-cost__send" disabled={!canSend}>
                                        {t.bard.send}
                                    </button>
                                    <AiCostIndicator
                                        label={t.aiCost.indicatorLabel}
                                        description={t.bard.costVaries}
                                    />
                                </span>
                            </div>

                            <FormFeedback error={actions.error ?? (jobFailed ? jobErrorMessage(job.data, t) : null)} />
                        </form>
                    )}
                </section>
            </div>

            <ConfirmModal
                open={pendingDelete !== null}
                title={t.bard.deleteConversation}
                question={pendingDelete ? t.bard.deleteConfirm(pendingDelete.title || t.bard.untitled) : ''}
                busy={actions.busy}
                error={actions.error}
                confirmLabel={t.bard.deleteConversation}
                busyLabel={t.common.loading}
                onClose={() => setPendingDelete(null)}
                onConfirm={async () => {
                    if (!pendingDelete) return;
                    await actions.remove(pendingDelete.id);
                    if (activeId === pendingDelete.id) setActiveId(null);
                    setPendingDelete(null);
                }}
            />
        </div>
    );

    function Exchange({ message, you }: { message: AskMessage; you: string }) {
        if (message.role === 'user') {
            return (
                <article className="bard-question">
                    <p className="bard-question__who">{you}</p>
                    <p className="bard-question__text">{message.content}</p>
                </article>
            );
        }
        return (
            <article className="bard-answer">
                {message.content.split(/\n{2,}/).map((paragraph, index) => (
                    <p key={index}>{paragraph}</p>
                ))}
                <p className="bard-answer__meta">
                    {message.cost_usd !== null && message.cost_usd > 0 && (
                        <span>{t.bard.charged(formatAiMoney(
                            message.cost_eur ?? message.cost_usd,
                            message.cost_eur !== null ? 'EUR' : 'USD',
                            locale,
                        ))}</span>
                    )}
                    {message.model && <span>{t.bard.answeredBy(message.model)}</span>}
                </p>
            </article>
        );
    }

    /**
     * The cost line: always visible, never a tooltip.
     *
     * Under BYOK it says which of the user's accounts the spend will go to,
     * before the question leaves for the model.
     */
    function CostLine({ estimate: data }: { estimate?: AskEstimate }) {
        if (!data) return <span className="bard-cost__line">{estimate.isError ? t.common.error : t.common.loading}</span>;
        return (
            <span className="bard-cost__line">
                <span className="bard-cost__price">{t.bard.costLine(data.provider, data.model)}</span>
                <span className="bard-cost__wallet">{t.bard.costVaries}</span>
            </span>
        );
    }
}

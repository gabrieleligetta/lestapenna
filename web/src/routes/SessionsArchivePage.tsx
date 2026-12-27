import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useCampaignSessions } from '../api/hooks';
import type { SessionSummary } from '../api/types';
import { Empty, ErrorState, Loading } from '../components/StateViews';
import { TimelineFlame } from '../components/TimelineFlame';
import { useLocale, useT } from '../i18n';
import './sessions.css';

const PAGE_SIZE = 100;

function dateValue(timestamp: number, locale: string): string {
    if (!timestamp) return '—';
    const milliseconds = timestamp < 100_000_000_000 ? timestamp * 1_000 : timestamp;
    return new Intl.DateTimeFormat(locale, { dateStyle: 'long' }).format(new Date(milliseconds));
}

export function SessionsArchivePage() {
    const { guildId = '', campaignId = '' } = useParams();
    const [offset, setOffset] = useState(0);
    /** The row the pointer is on: only that one's flame burns. */
    const [lit, setLit] = useState<string | null>(null);
    const { data, isLoading, isError, error } = useCampaignSessions(campaignId, PAGE_SIZE, offset);
    const { locale } = useLocale();
    const t = useT();
    const base = `/guilds/${guildId}/campaigns/${campaignId}/sessions`;
    const campaignPath = `/guilds/${guildId}/campaigns/${campaignId}`;

    function notices(session: SessionSummary): string[] {
        const status = session.processing_phase === 'ERROR'
            ? t.sessions.archiveFailed
            : session.processing_phase && !['IDLE', 'DONE'].includes(session.processing_phase)
                ? t.sessions.archiveWorking
                : null;
        return [
            status,
            session.audio_degraded === 1 ? t.sessions.archiveAudioDegraded : null,
            session.chronicle_ready === 0 ? t.sessions.archiveChronicleAwaited : null,
            session.transcript_ready === 0 ? t.sessions.transcriptAwaited : null,
        ].filter((value): value is string => value !== null);
    }

    return (
        <div className="sessions-archive">
            <header className="sessions-archive__header">
                <p className="sessions-eyebrow">{t.sessions.eyebrow}</p>
                <h1>{t.sessions.archiveTitle}</h1>
                <p>{t.sessions.archiveSubtitle}</p>
            </header>

            {isLoading && <Loading />}
            {isError && <ErrorState error={error} />}
            {!isLoading && !isError && (data?.items.length ?? 0) === 0 && (
                <Empty message={t.sessions.empty} action={<Link to={campaignPath}>{t.nav.overview}</Link>} />
            )}

            {data && data.items.length > 0 && (
                <>
                    <ol className="session-index">
                        {data.items.map((session) => (
                            <li key={session.session_id} className="session-index__item">
                                {/* Outside the link on purpose: the link takes a transform on
                                    hover, and a transform would become this marker's containing
                                    block and tear it off the timeline. See `sessions.css`. */}
                                <span className="session-index__marker" aria-hidden="true" />
                                <TimelineFlame active={lit === session.session_id} />
                                <Link
                                    to={`${base}/${session.session_id}`}
                                    className="session-index__link"
                                    onMouseEnter={() => setLit(session.session_id)}
                                    onMouseLeave={() => setLit((current) => (current === session.session_id ? null : current))}
                                    onFocus={() => setLit(session.session_id)}
                                    onBlur={() => setLit((current) => (current === session.session_id ? null : current))}
                                >
                                    <span className="session-index__date">{dateValue(session.start_time, locale)}</span>
                                    <strong>{session.title ?? t.sessions.untitled}</strong>
                                    <span className="session-index__number">
                                        {session.session_number == null
                                            ? t.sessions.openSession
                                            : t.sessions.sessionNumber(session.session_number)}
                                    </span>
                                    {notices(session).length > 0 && (
                                        <span className="session-index__status">{notices(session).join(' · ')}</span>
                                    )}
                                </Link>
                            </li>
                        ))}
                    </ol>

                    {data.total > PAGE_SIZE && (
                        <nav className="sessions-pagination" aria-label={t.sessions.archivePagination}>
                            <button
                                type="button"
                                disabled={offset === 0}
                                onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
                            >
                                {t.common.prev}
                            </button>
                            <span>
                                {t.sessions.pageOf(Math.floor(offset / PAGE_SIZE) + 1, Math.ceil(data.total / PAGE_SIZE))}
                                {' · '}
                                {t.common.range(offset + 1, offset + data.items.length, data.total)}
                            </span>
                            <button
                                type="button"
                                disabled={offset + data.items.length >= data.total}
                                onClick={() => setOffset(offset + PAGE_SIZE)}
                            >
                                {t.common.next}
                            </button>
                        </nav>
                    )}
                </>
            )}
        </div>
    );
}

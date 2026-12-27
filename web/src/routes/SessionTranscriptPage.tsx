import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { clock as clockOfSeconds } from '../clock';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useSessionDetail, useSessionTranscript, useTranscriptMutations } from '../api/hooks';
import { Empty, ErrorState, Loading } from '../components/StateViews';
import { Icon } from '../components/icons';
import { ConfirmModal } from '../components/ConfirmModal';
import { Modal } from '../components/Modal';
import { useLocale, useT } from '../i18n';
import { formatSessionTimestamp } from './sessionPresentation';
import {
    EMPTY_TRANSCRIPT_DOCUMENT,
    foldTranscriptText,
    readTranscript,
    transcriptLineIsSuspect,
    transcriptLineNeedsAttention,
    transcriptLineSkipped,
    transcriptLineToListen,
    type TranscriptCut,
    type TranscriptLine,
} from './sessionTranscriptModel';
import './sessions.css';
import './transcript.css';

/** m:ss, and h:mm:ss once the session has run past the hour. */
/** This page counts in milliseconds; the shared formatter counts in seconds. */
const clock = (ms: number) => clockOfSeconds(ms / 1000);

/** How close to the middle of the viewport a line has to be to count as «here». */
const READING_BAND = '-45% 0px -45% 0px';

/** The spoken line, with what is being searched for marked inside it. */
function Spoken({ text, folded, needle }: { text: string; folded: string; needle: string }) {
    if (!needle) return <>{text}</>;
    const parts: ReactNode[] = [];
    let cut = 0;
    let found = folded.indexOf(needle);
    while (found !== -1) {
        if (found > cut) parts.push(text.slice(cut, found));
        parts.push(<mark key={found}>{text.slice(found, found + needle.length)}</mark>);
        cut = found + needle.length;
        found = folded.indexOf(needle, cut);
    }
    parts.push(text.slice(cut));
    return <>{parts}</>;
}

/** What the reader is looking at: everything, or one side of the doubt. */
type TranscriptFilter = 'all' | 'clean' | 'suspect' | 'listen' | 'skipped';

/**
 * A line somebody has to look at: words the measurement doubts, or a fragment
 * no engine could read at all. Two different failures, one question for the
 * reader — listen, then keep it, fix it or throw it away — so they share a
 * filter rather than each having their own.
 */
export function SessionTranscriptPage() {
    const { guildId = '', campaignId = '', sessionId = '' } = useParams();
    const sessionQuery = useSessionDetail(campaignId, sessionId);
    const transcriptQuery = useSessionTranscript(campaignId, sessionId, true);
    const { busy, error: mutationError, deleteFragment, deleteSuspectFragments, clearMark, undoVerdict, saveManualTranscription } =
        useTranscriptMutations(campaignId, sessionId);
    const { locale } = useLocale();
    const t = useT();

    const [search] = useSearchParams();
    // Arriving from the «what stopped this evening» panel means arriving to look
    // at the trouble, not to read the session from the top.
    const wanted = search.get('filter');
    const [filter, setFilter] = useState<TranscriptFilter>(
        wanted === 'suspect' || wanted === 'clean' || wanted === 'listen' || wanted === 'skipped' ? wanted : 'all',
    );
    const [cut, setCut] = useState<TranscriptCut>('scene');
    const [muted, setMuted] = useState<string[]>([]);
    const [query, setQuery] = useState('');
    const [match, setMatch] = useState(0);
    // The filename, because deleting is per fragment: one fragment can hold several
    // lines and the doubt is about its audio, so they go together or not at all.
    const [pendingFragment, setPendingFragment] = useState<string | null>(null);
    const [purging, setPurging] = useState(false);
    const [opened, setOpened] = useState<number | null>(null);
    /** The line being written by hand, and what has been typed into it. */
    const [writing, setWriting] = useState<TranscriptLine | null>(null);
    const [draft, setDraft] = useState('');
    /**
     * The one line in the document that holds a tab stop.
     *
     * Four controls on 1067 lines is four thousand tab stops between the search
     * box and the footer. So the column is a single stop: Tab reaches the line
     * the reader left off at, the arrows walk the document, Enter plays it, and
     * Tab again steps into that line's own margin.
     */
    const [cursor, setCursor] = useState(0);
    /** Where the pointer is aiming on the session bar, 0 to 1. */
    const [aiming, setAiming] = useState<number | null>(null);
    const [here, setHere] = useState(0);
    const [speaking, setSpeaking] = useState<number | null>(null);
    // The fragment a verdict button is about to settle: a verdict covers every line
    // the fragment produced, so they are lit together before the click (17-10-2026).
    const [judging, setJudging] = useState<string | null>(null);
    const [playing, setPlaying] = useState(false);
    const [silence, setSilence] = useState(false);
    /** The mix is answering for a fragment that is gone, and the reader must know. */
    const [borrowed, setBorrowed] = useState(false);

    const docRef = useRef<HTMLDivElement>(null);
    const barRef = useRef<HTMLElement>(null);
    const audioRef = useRef<HTMLAudioElement>(null);
    const dragged = useRef(false);
    const follow = useRef(false);
    const playbackRef = useRef<
        { src: string; from: number; until: number | null; session: boolean; line: number; swapped: boolean } | null
    >(null);

    const base = `/api/v1/campaigns/${encodeURIComponent(campaignId)}/sessions/${encodeURIComponent(sessionId)}`;
    const transcript = transcriptQuery.data;
    const unknownSpeaker = t.sessions.unknownSpeaker;
    const nowhere = t.sessions.unnamedPlace;

    const doc = useMemo(
        () => (transcript ? readTranscript(transcript, unknownSpeaker, nowhere, cut) : EMPTY_TRANSCRIPT_DOCUMENT),
        [transcript, unknownSpeaker, nowhere, cut],
    );


    const visible = useMemo(() => doc.lines.filter(line => {
        if (muted.includes(line.speaker)) return false;
        // A discarded line is not part of the evening: only its own filter shows it,
        // and «Da ascoltare» when it was drawn in the sample.
        if (filter === 'skipped') return transcriptLineSkipped(line);
        if (line.skipped && filter !== 'listen') return false;
        if (filter === 'suspect') return transcriptLineIsSuspect(line);
        if (filter === 'listen') return transcriptLineToListen(line);
        if (filter === 'clean') return !transcriptLineNeedsAttention(line);
        return true;
    }), [doc, filter, muted]);

    const needle = foldTranscriptText(query.trim());
    const matches = useMemo(
        () => (needle.length < 2 ? [] : visible.filter(line => line.folded.includes(needle)).map(line => line.index)),
        [visible, needle],
    );
    // Silencing a voice can shrink the results under the reader's feet, and a
    // count pointing past the end marks nothing while still claiming a place.
    const at = Math.min(match, Math.max(0, matches.length - 1));

    const jump = useCallback((selector: string) => {
        const target = document.querySelector(selector);
        if (target) target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, []);

    /** The first line still on the page at or after this one. */
    const nearest = useCallback((index: number) => {
        for (const line of visible) if (line.index >= index) return line.index;
        return visible.length ? visible[visible.length - 1].index : null;
    }, [visible]);

    /** The line being spoken at this instant of the session. */
    const speakingAt = useCallback((ms: number) => {
        const lines = doc.lines;
        let low = 0;
        let high = lines.length - 1;
        let found = 0;
        while (low <= high) {
            const middle = (low + high) >> 1;
            if (lines[middle].at <= ms) { found = middle; low = middle + 1; } else high = middle - 1;
        }
        return lines.length ? lines[found].index : null;
    }, [doc]);

    /**
     * `swapped` marks a source the page chose after the first one failed. It is
     * how the fallback stays a fallback: the mix and the fragment each stand in
     * for the other, so without it a session whose audio is entirely gone would
     * hand them back and forth for ever.
     */
    const listen = useCallback((line: TranscriptLine, session: boolean, swapped = false) => {
        const audio = audioRef.current;
        if (!audio) return;
        const current = playbackRef.current;
        // Pressing pause has to pause. While the session plays the lit line is the
        // one being *spoken*, which walks away from the line that was pressed, so
        // matching on the pressed index alone made the pause button seek instead.
        if (playing && current && current.session === session
            && (current.line === line.index || speaking === line.index)) {
            audio.pause();
            return;
        }
        // A mix standing in for a lost fragment answers for that line, not for the
        // rest of the evening: the reader asked for one speaker, and what they get
        // instead is the whole table — bounded, and said out loud below.
        const spoken = line.offsetStart != null && line.offsetEnd != null ? line.offsetEnd - line.offsetStart : null;
        const wanted = session
            ? {
                src: `${base}/audio`,
                from: line.at / 1000,
                until: swapped && spoken != null ? line.at / 1000 + spoken : null,
                session: true,
                line: line.index,
                swapped,
            }
            : {
                src: `${base}/recordings/${encodeURIComponent(line.filename ?? '')}/audio`,
                // The line pressed, and only it: «hear this line alone» says so. Starting from
                // the fragment's first phrase played somebody else's words (17-10-2026).
                from: line.offsetStart ?? 0,
                until: line.offsetEnd,
                session: false,
                line: line.index,
                swapped,
            };
        playbackRef.current = wanted;
        follow.current = session && !swapped;
        setSilence(false);
        setBorrowed(session && swapped);
        setSpeaking(line.index);
        if (audio.getAttribute('src') !== wanted.src) {
            audio.setAttribute('src', wanted.src);
            audio.load();
            return;
        }
        audio.currentTime = wanted.from;
        void audio.play().catch(() => undefined);
    }, [base, playing, speaking]);

    // Where the eye is, when the ear is not leading: the line crossing the
    // middle band of the window. One observer for the page — the alternative is
    // measuring a thousand offsets on every scroll frame.
    useEffect(() => {
        const doc_ = docRef.current;
        // Guarded rather than assumed: without an observer the bar simply stops
        // following the eye, and every other way of reading the page still works.
        if (!doc_ || typeof IntersectionObserver === 'undefined') return;
        const inside = new Set<number>();
        const observer = new IntersectionObserver(entries => {
            for (const entry of entries) {
                const index = Number((entry.target as HTMLElement).dataset.line);
                if (entry.isIntersecting) inside.add(index);
                else inside.delete(index);
            }
            if (inside.size) setHere(Math.min(...inside));
        }, { rootMargin: READING_BAND });
        for (const element of doc_.querySelectorAll('[data-line]')) observer.observe(element);
        return () => observer.disconnect();
    }, [visible]);

    // Following stops the moment the reader takes the page back.
    useEffect(() => {
        if (!playing) return;
        const release = () => { follow.current = false; };
        window.addEventListener('wheel', release, { passive: true });
        window.addEventListener('touchmove', release, { passive: true });
        return () => {
            window.removeEventListener('wheel', release);
            window.removeEventListener('touchmove', release);
        };
    }, [playing]);

    useEffect(() => {
        if (!follow.current || speaking === null) return;
        const element = document.getElementById(`tx-${speaking}`);
        if (!element) return;
        const box = element.getBoundingClientRect();
        if (box.top > 120 && box.bottom < window.innerHeight - 120) return;
        element.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, [speaking]);

    if (sessionQuery.isLoading || transcriptQuery.isLoading) return <Loading />;
    if (sessionQuery.isError || transcriptQuery.isError) {
        return <ErrorState error={sessionQuery.error ?? transcriptQuery.error} />;
    }

    const session = sessionQuery.data;
    if (!session || !transcript) return <ErrorState />;

    const title = session.title ?? t.sessions.untitled;
    // Gates the filter buttons too, so an evening whose only trouble is a hole
    // still offers a way to see nothing but its holes.
    const suspectCount = doc.lines.filter(transcriptLineIsSuspect).length;
    // The grey zone, counted apart: the bin leaves it (backend getSuspectRecordings),
    // so it gets its own filter and its own summary instead of a share of the bin's.
    const listenCount = doc.lines.filter(transcriptLineToListen).length;
    const skippedCount = doc.lines.filter(transcriptLineSkipped).length;
    // Below the page's early returns, so a plain loop and not a hook.
    // While a doubted line plays, the other lines of its fragment are lit like the
    // verdict's: the check settles all of them, so the reader sees what else to hear.
    const speakingLine = speaking !== null ? doc.lines[speaking] : undefined;
    const hearing = playing && playbackRef.current && !playbackRef.current.session && speakingLine?.reason
        ? speakingLine.filename
        : null;
    const fragmentLines = new Map<string, number>();
    for (const line of doc.lines) if (line.filename) fragmentLines.set(line.filename, (fragmentLines.get(line.filename) ?? 0) + 1);
    const verdictLabel = (line: TranscriptLine): string => {
        const label = line.skipped ? t.sessions.restoreFragment : line.reason ? t.sessions.keepFragment : t.sessions.verifyFragment;
        const lines = fragmentLines.get(line.filename ?? '') ?? 1;
        return lines > 1 ? `${label} · ${t.sessions.fragmentLines(lines)}` : label;
    };
    const filters: TranscriptFilter[] = [
        ...(suspectCount + listenCount + skippedCount > 0 ? ['all', 'clean'] as const : []),
        ...(suspectCount > 0 ? ['suspect'] as const : []),
        ...(listenCount > 0 ? ['listen'] as const : []),
        ...(skippedCount > 0 ? ['skipped'] as const : []),
    ];
    // Missing from the archive splits three ways, and the server counts only two
    // of them: whatever is neither waiting nor refused is no longer anywhere.
    const waitingFragments = transcript.recoverableFragments ?? 0;
    const blockedFragments = transcript.blockedFragments ?? 0;
    const lostFragments = Math.max(0, (transcript.unarchivedFragments ?? 0) - waitingFragments - blockedFragments);

    const minutes = Math.round(doc.span / 60_000);
    const shown = new Set(visible.map(line => line.scene));
    const position = doc.lines[speaking ?? here]?.at ?? 0;

    const goTo = (index: number | null) => {
        if (index === null) return;
        jump(`#tx-${index}`);
        setHere(index);
    };

    const scrub = (clientX: number) => {
        const bar = barRef.current;
        if (!bar || !doc.lines.length) return;
        const box = bar.getBoundingClientRect();
        const ratio = Math.min(1, Math.max(0, (clientX - box.left) / box.width));
        goTo(nearest(speakingAt(ratio * doc.span) ?? 0));
    };

    const moveMatch = (step: number) => {
        if (!matches.length) return;
        const next = (at + step + matches.length) % matches.length;
        setMatch(next);
        goTo(matches[next]);
    };

    // Ten minutes: fine enough to aim at on a three-hour session, coarse enough
    // that a twenty-minute scene is not a comb.
    const TICK = 600_000;
    const ticks: number[] = [];
    for (let t = TICK; t < doc.span; t += TICK) ticks.push(t);

    let lastScene = -1;
    let lastVoice = '';

    return (
        <article className="session-transcript-page" aria-labelledby="session-transcript-title">
            <header className="session-transcript-page__header">
                <h1 id="session-transcript-title">{t.sessions.transcript}</h1>
                <p className="session-transcript-page__session-title">{title}</p>
                <p className="tx-colophon">
                    {[
                        session.session_number == null ? null : t.sessions.sessionNumber(session.session_number),
                        formatSessionTimestamp(session.start_time, locale),
                        t.sessions.hoursMinutes(Math.floor(minutes / 60), minutes % 60),
                        t.sessions.lineCount(doc.lines.length),
                        t.sessions.voiceCount(doc.voices.length),
                        cut === 'place' ? t.sessions.placeCount(doc.scenes.length) : t.sessions.sceneCount(doc.scenes.length),
                    ].filter(Boolean).join(' · ')}
                </p>
                <Link className="session-transcript-page__back" to={`/guilds/${guildId}/campaigns/${campaignId}/sessions/${sessionId}`}>
                    <Icon name="arrowLeft" />
                    {t.sessions.backToSession}
                </Link>
            </header>

            {/* Three different sentences, because they ask for three different
                things, and a session can be in all three states at once — which is
                why they are shown together rather than one instead of another.
                Audio the queue still holds asks for patience; audio the archive
                refused asks for an administrator; audio that is on neither the
                archive nor the disk is not a warning at all, it is an epitaph, and
                what those minutes have left is the mix each line falls back to. */}
            {waitingFragments > 0 && (
                <p className="form-error" role="alert">{t.sessions.fragmentsNotArchived(waitingFragments)}</p>
            )}
            {blockedFragments > 0 && (
                <p className="form-error" role="alert">{t.sessions.fragmentsBlocked(blockedFragments)}</p>
            )}
            {lostFragments > 0 && (
                <p className="form-error" role="alert">{t.sessions.fragmentsLostForever(lostFragments)}</p>
            )}
            {mutationError && <p className="form-error" role="alert">{mutationError}</p>}

            {doc.lines.length > 0 && (
                <div className="tx-tools">
                    <div className="tx-tools__row">
                        <div className="tx-find">
                            <Icon name="search" className="tx-find__glyph" />
                            <input
                                type="search"
                                name="transcript-search"
                                value={query}
                                placeholder={t.sessions.searchTranscript}
                                aria-label={t.sessions.searchTranscript}
                                onChange={event => { setQuery(event.target.value); setMatch(0); }}
                                onKeyDown={event => {
                                    if (event.key !== 'Enter') return;
                                    event.preventDefault();
                                    moveMatch(event.shiftKey ? -1 : 1);
                                }}
                            />
                            <span className="tx-find__count" role="status" aria-live="polite">
                                {needle.length === 1 ? t.sessions.searchMinimum : needle.length < 2 ? '' : matches.length === 0
                                    ? t.sessions.noMatches
                                    : t.sessions.matchCount(at + 1, matches.length)}
                            </span>
                            {matches.length > 0 && (
                                <span className="tx-find__steps">
                                    <button type="button" aria-label={t.sessions.previousMatch} onClick={() => moveMatch(-1)}>
                                        <Icon name="arrowLeft" />
                                    </button>
                                    <button type="button" aria-label={t.sessions.nextMatch} onClick={() => moveMatch(1)}>
                                        <Icon name="arrowRight" />
                                    </button>
                                </span>
                            )}
                        </div>

                        <div className="tx-voices" role="group" aria-label={t.sessions.voicesLabel}>
                            {doc.voices.map(voice => (
                                <button
                                    key={voice.name}
                                    type="button"
                                    className={`tx-voice${muted.includes(voice.name) ? ' is-muted' : ''}`}
                                    aria-pressed={!muted.includes(voice.name)}
                                    onClick={() => setMuted(current => current.includes(voice.name)
                                        ? current.filter(name => name !== voice.name)
                                        : [...current, voice.name])}
                                >
                                    {voice.name}
                                    <span className="tx-voice__count">{voice.lines}</span>
                                </button>
                            ))}
                            {filters.map(option => (
                                <button
                                    key={option}
                                    type="button"
                                    className={`tx-voice tx-voice--doubt${filter === option ? ' is-on' : ''}`}
                                    aria-pressed={filter === option}
                                    onClick={() => setFilter(option)}
                                >
                                    {t.sessions.transcriptFilter[option]}
                                </button>
                            ))}
                        </div>

                        {/* Two cuts of one evening, so which one the timeline is drawn on is
                            the reader's question. On every session, not only the ones already
                            cut into scenes: a control that comes and goes between sessions
                            costs more than one that occasionally has little to show, and a
                            session with no headings yet falls back to its places under either
                            label. */}
                        <div className="tx-cut" role="group" aria-label={t.sessions.transcriptCut.label}>
                            {(['scene', 'place'] as TranscriptCut[]).map(option => (
                                <button
                                    key={option}
                                    type="button"
                                    className={`tx-voice${cut === option ? ' is-on' : ''}`}
                                    aria-pressed={cut === option}
                                    onClick={() => setCut(option)}
                                >
                                    {t.sessions.transcriptCut[option]}
                                </button>
                            ))}
                        </div>
                    </div>

                    <details className="tx-help">
                        <summary id="tx-line-help">{t.sessions.lineActionsHint}</summary>
                        <p>{t.sessions.transcriptHelp}</p>
                    </details>

                    {/* The session drawn to its own scale: every scene as wide as it
                        was long, the flagged moments where they actually fall, and
                        the reading position walking across it. */}
                    <nav
                        ref={barRef}
                        className="tx-bar"
                        aria-label={t.sessions.sessionBar}
                        onPointerDown={() => { dragged.current = false; }}
                        onPointerLeave={() => setAiming(null)}
                        onPointerMove={event => {
                            if (event.pointerType !== 'mouse') return;
                            const box = event.currentTarget.getBoundingClientRect();
                            setAiming(Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)));
                            // A finger dragging this bar is asking to see the scenes
                            // past the edge, not to scrub the document.
                            if (event.buttons !== 1) return;
                            dragged.current = true;
                            scrub(event.clientX);
                        }}
                    >
                        {doc.scenes.map(scene => {
                            const from = doc.lines[scene.at].at;
                            const span = Math.max(1, doc.lines[scene.until].at - from);
                            const inside = (at: number) => `${Math.min(100, Math.max(0, ((at - from) / span) * 100))}%`;
                            const reading = doc.lines[speaking ?? here]?.scene === scene.index;

                            return (
                                <button
                                    key={scene.index}
                                    type="button"
                                    className={`tx-bar__scene${reading ? ' is-here' : ''}`}
                                    aria-current={reading ? 'true' : undefined}
                                    style={{ flexGrow: span }}
                                    disabled={!shown.has(scene.index)}
                                    title={t.sessions.sceneJump(scene.label, clock(from))}
                                    onClick={event => {
                                        if (dragged.current) return;
                                        // detail 0 is the keyboard: it has no x to aim with.
                                        if (event.detail === 0) jump(`#tx-scene-${scene.index}`);
                                        else scrub(event.clientX);
                                    }}
                                >
                                    <span>{scene.label}</span>
                                    {ticks.filter(t => t > from && t < from + span).map(t => (
                                        <span
                                            key={t}
                                            className={`tx-bar__tick${t % (TICK * 3) === 0 ? ' is-hour' : ''}`}
                                            aria-hidden="true"
                                            style={{ left: inside(t) }}
                                        />
                                    ))}
                                    {/* Placed inside the scene they fall in, not on the bar: a
                                        segment has a floor width so its name stays a name, and
                                        that floor makes the bar's pixels stop being minutes. */}
                                    {doc.lines.slice(scene.at, scene.until + 1).map(line => (line.reason ? (
                                        <span
                                            key={line.index}
                                            className={`tx-bar__mark${transcriptLineToListen(line) ? ' tx-bar__mark--listen' : ''}`}
                                            aria-hidden="true"
                                            style={{ left: inside(line.at) }}
                                        />
                                    ) : null))}
                                    {reading && (
                                        <span className="tx-bar__here" aria-hidden="true" style={{ left: inside(position) }} />
                                    )}
                                </button>
                            );
                        })}
                        {aiming !== null && (
                            <span className="tx-bar__aim" aria-hidden="true" style={{ left: `${aiming * 100}%` }}>
                                {clock(aiming * doc.span)}
                            </span>
                        )}
                    </nav>

                    {/* What the ear is on, where the controls are. Following a
                        three-hour mix means the reader can be a thousand lines
                        from the button they pressed. */}
                    {(playing || silence) && (
                        <p className="tx-playing" role="status">
                            {silence ? t.sessions.fragmentAudioUnavailable : borrowed ? (
                                <span className="tx-playing__borrowed">{t.sessions.fragmentFromMaster}</span>
                            ) : (
                                <>
                                    <button type="button" className="tx-playing__where" onClick={() => goTo(speaking)}>
                                        {doc.lines[speaking ?? 0]?.speaker} · {clock(doc.lines[speaking ?? 0]?.at ?? 0)}
                                    </button>
                                    <button
                                        type="button"
                                        className="tx-playing__stop"
                                        onClick={() => audioRef.current?.pause()}
                                    >
                                        <Icon name="pause" />
                                        {t.sessions.stopListening}
                                    </button>
                                </>
                            )}
                        </p>
                    )}
                </div>
            )}

            {/* An apparatus line, not a control in the toolbar and not a footnote
                at the end of the document.

                It began life after the transcript, where a reader who came to
                deal with the flagged passages could not reach it: on an evening
                of 863 lines it started 72,000 pixels down. Moved up among the
                filter chips it collided with them — a full sentence and a red
                button wedged between pills. It belongs where it is now, over the
                document it governs, saying which passages it speaks for: the
                seal that marks them one by one, the count, the caution, and the
                one action that applies to all of them at once. */}
            {suspectCount > 0 && (
                <p className="tx-purge">
                    <Icon name="flag" className="tx-purge__seal" />
                    <span>{t.sessions.suspectSummary(suspectCount)}</span>
                    <button type="button" className="danger-button" onClick={() => setPurging(true)}>
                        <Icon name="trash" />
                        {t.sessions.deleteAllSuspect}
                    </button>
                </p>
            )}
            {listenCount > 0 && (
                <p className="tx-purge tx-purge--listen">
                    <Icon name="flag" className="tx-purge__seal" />
                    <span>{t.sessions.listenSummary(listenCount)}</span>
                    {filter !== 'listen' && (
                        <button type="button" onClick={() => setFilter('listen')}>
                            {t.sessions.transcriptFilter.listen}
                        </button>
                    )}
                </p>
            )}

            <section className="session-transcript-page__sheet" aria-label={t.sessions.transcript}>
                {doc.lines.length === 0 ? (
                    <Empty message={t.sessions.transcriptEmpty} />
                ) : visible.length === 0 ? (
                    <Empty
                        message={t.sessions.nothingShown}
                        action={(
                            <button type="button" onClick={() => { setMuted([]); setFilter('all'); }}>
                                {t.sessions.clearFilters}
                            </button>
                        )}
                    />
                ) : (
                    <div className="tx-doc" ref={docRef}>
                        {visible.map(line => {
                            const newScene = line.scene !== lastScene;
                            const newVoice = newScene || line.speaker !== lastVoice;
                            lastScene = line.scene;
                            lastVoice = line.speaker;
                            const scene = doc.scenes[line.scene];
                            const isOpen = opened === line.index;
                            const isSpeaking = speaking === line.index && playing;

                            return (
                                <div key={line.index} className="tx-run">
                                    {newScene && scene && (
                                        <h2 className="tx-scene" id={`tx-scene-${scene.index}`}>
                                            <span className="tx-scene__name">{scene.label}</span>
                                            {scene.place !== scene.label && (
                                                <span className="tx-scene__place">{scene.place}</span>
                                            )}
                                            <span className="tx-scene__span">
                                                {clock(doc.lines[scene.at].at)} · {t.sessions.lineCount(scene.lines)}
                                            </span>
                                        </h2>
                                    )}
                                    <p
                                        id={`tx-${line.index}`}
                                        data-line={line.index}
                                        tabIndex={cursor === line.index ? 0 : -1}
                                        aria-describedby="tx-line-help"
                                        onFocus={() => setCursor(line.index)}
                                        onKeyDown={event => {
                                            if (event.key === 'Enter' || event.key === ' ') {
                                                event.preventDefault();
                                                listen(line, doc.base !== null);
                                                return;
                                            }
                                            const step = event.key === 'ArrowDown' ? 1
                                                : event.key === 'ArrowUp' ? -1 : 0;
                                            if (step === 0) return;
                                            event.preventDefault();
                                            const seat = visible.findIndex(other => other.index === line.index);
                                            const next = visible[seat + step];
                                            if (!next) return;
                                            setCursor(next.index);
                                            document.getElementById(`tx-${next.index}`)?.focus();
                                        }}
                                        className={[
                                            'tx-line',
                                            line.reason || line.skipped ? 'tx-line--doubted' : '',
                                            line.skipped ? 'tx-line--skipped' : '',
                                            isSpeaking ? 'is-speaking' : '',
                                            isOpen ? 'is-open' : '',
                                            line.filename !== null && (line.filename === judging || line.filename === hearing)
                                                ? 'is-judged' : '',
                                            matches[at] === line.index ? 'is-found' : '',
                                        ].filter(Boolean).join(' ')}
                                        onClick={() => setOpened(current => (current === line.index ? null : line.index))}
                                    >
                                        <span className="tx-line__at">
                                            {clock(line.at)}
                                            {(line.reason || line.skipped) && (
                                                <Icon
                                                    name="flag"
                                                    className={`tx-line__seal${transcriptLineToListen(line) || line.skipped ? ' tx-line__seal--listen' : ''}`}
                                                />
                                            )}
                                            {line.verified && !line.reason && line.filename && (
                                                // The seal is also the way back: a «real» given by mistake
                                                // is withdrawn here, and the fragment is judged again.
                                                <button
                                                    type="button"
                                                    className="tx-line__seal tx-line__seal--verified"
                                                    aria-label={`${t.sessions.verifiedSeal} · ${t.sessions.undoVerdict}`}
                                                    title={`${t.sessions.verifiedSeal} · ${t.sessions.undoVerdict}`}
                                                    tabIndex={cursor === line.index ? 0 : -1}
                                                    disabled={busy}
                                                    onClick={event => { event.stopPropagation(); void undoVerdict(line.filename!); }}
                                                >
                                                    <Icon name="check" />
                                                </button>
                                            )}
                                        </span>
                                        {newVoice && <span className="tx-line__who">{line.speaker}</span>}
                                        <span className="tx-line__said">
                                            {line.lost
                                                ? <><Icon name="lost" /> {t.sessions.lostFragment}</>
                                                : <Spoken text={line.text} folded={line.folded} needle={needle} />}
                                        </span>
                                        {line.skipped ? (
                                            <span className="tx-line__doubt">{t.sessions.skippedReason(line.skipReason ?? '')}</span>
                                        ) : line.reason && (
                                            <span className="tx-line__doubt">{t.sessions.suspectReason(line.reason)}</span>
                                        )}
                                        <span className="tx-line__margin">
                                            {/* Listening on top, deciding underneath, and a gap between
                                                them. They used to sit in one row, so «play» was next to
                                                «not a hallucination»: a slip of the mouse approved a
                                                passage instead of playing it, and the badge went away
                                                without anybody having listened.

                                                Two ways to hear the same words, and they are not the
                                                same answer. The fragment is the speaker alone, bounded
                                                by this line's own offsets — one voice, nothing on top
                                                of it — which is what settling a doubt actually needs,
                                                so it comes first. The session mix is the room: it
                                                carries on past this line and the reading follows it. */}
                                            <span className="tx-act-group">
                                                {line.filename && (
                                                    <button
                                                        type="button"
                                                        className="tx-act"
                                                        aria-label={t.sessions.listenFragment}
                                                        tabIndex={cursor === line.index ? 0 : -1}
                                                        title={t.sessions.listenFragment}
                                                        onClick={event => { event.stopPropagation(); listen(line, false); }}
                                                    >
                                                        <Icon name="clip" />
                                                    </button>
                                                )}
                                                {doc.base !== null && (
                                                    <button
                                                        type="button"
                                                        className="tx-act"
                                                        aria-label={isSpeaking ? t.sessions.stopListening : t.sessions.listenFrom}
                                                        tabIndex={cursor === line.index ? 0 : -1}
                                                        title={isSpeaking ? t.sessions.stopListening : t.sessions.listenFrom}
                                                        onClick={event => { event.stopPropagation(); listen(line, true); }}
                                                    >
                                                        <Icon name={isSpeaking ? 'pause' : 'play'} />
                                                    </button>
                                                )}
                                            </span>
                                            <span className="tx-act-group">
                                            {/* On a hole it writes the words for the first time; on a
                                                line that has them it puts them right. Both start from
                                                what is there, so a correction is an edit and not a
                                                retyping — and neither settles the doubt, which stays
                                                the reader's own decision, next to it. */}
                                            {line.filename && (
                                                <button
                                                    type="button"
                                                    className="tx-act"
                                                    aria-label={line.lost ? t.sessions.writeFragment : t.sessions.correctLine}
                                                    tabIndex={cursor === line.index ? 0 : -1}
                                                    title={line.lost ? t.sessions.writeFragment : t.sessions.correctLine}
                                                    onClick={event => {
                                                        event.stopPropagation();
                                                        setWriting(current => (current?.index === line.index ? null : line));
                                                        setDraft(line.lost ? '' : line.text);
                                                    }}
                                                >
                                                    <Icon name="edit" />
                                                </button>
                                            )}
                                            {/* No confirmation: this only takes a badge away, and
                                                the reader has just listened to decide it. On a line
                                                nobody doubted it says the same thing — listened to,
                                                real — so the verdict is kept as a label for the
                                                hallucination dataset (hallucination_label). */}
                                            {line.filename && !line.lost && (line.reason || line.skipped || !line.verified) && (
                                                <button
                                                    type="button"
                                                    className="tx-act tx-act--keep"
                                                    aria-label={verdictLabel(line)}
                                                    tabIndex={cursor === line.index ? 0 : -1}
                                                    title={verdictLabel(line)}
                                                    onMouseEnter={() => setJudging(line.filename)}
                                                    onMouseLeave={() => setJudging(null)}
                                                    onFocus={() => setJudging(line.filename)}
                                                    onBlur={() => setJudging(null)}
                                                    disabled={busy}
                                                    onClick={event => { event.stopPropagation(); void clearMark(line.filename!); }}
                                                >
                                                    <Icon name="check" />
                                                </button>
                                            )}
                                            {line.filename && (
                                                <button
                                                    type="button"
                                                    className="tx-act tx-act--drop"
                                                    aria-label={t.sessions.deleteFragment}
                                                    tabIndex={cursor === line.index ? 0 : -1}
                                                    title={t.sessions.deleteFragment}
                                                    onClick={event => { event.stopPropagation(); setPendingFragment(line.filename); }}
                                                >
                                                    <Icon name="trash" />
                                                </button>
                                            )}
                                            </span>
                                        </span>
                                    </p>
                                </div>
                            );
                        })}
                    </div>
                )}
            </section>

            {/* One element for the page. A player per line meant a thousand of
                them, each with its own scrubber measuring two seconds. */}
            <audio
                ref={audioRef}
                preload="none"
                onPlay={() => setPlaying(true)}
                onPause={() => setPlaying(false)}
                onEnded={() => setPlaying(false)}
                onLoadedMetadata={event => {
                    const wanted = playbackRef.current;
                    if (!wanted) return;
                    event.currentTarget.currentTime = wanted.from;
                    void event.currentTarget.play().catch(() => undefined);
                }}
                onTimeUpdate={event => {
                    const audio = event.currentTarget;
                    const wanted = playbackRef.current;
                    if (!wanted) return;
                    // The end of a clip is the end of the clip: stop there rather
                    // than running on into whoever spoke next.
                    if (wanted.until !== null && audio.currentTime >= wanted.until) {
                        audio.pause();
                        return;
                    }
                    if (wanted.session) setSpeaking(speakingAt(audio.currentTime * 1000));
                }}
                onError={() => {
                    const wanted = playbackRef.current;
                    if (!wanted) return;
                    // The mix is missing, so the fragment is what is left — and the
                    // other way round, because retention prunes fragments and one bad
                    // transcode can truncate a whole afternoon of them.
                    const line = doc.lines[wanted.line];
                    if (!wanted.swapped && wanted.session && line?.filename) { listen(line, false, true); return; }
                    if (!wanted.swapped && !wanted.session && doc.base !== null) { listen(line, true, true); return; }
                    setBorrowed(false);
                    playbackRef.current = null;
                    setSilence(true);
                }}
            />

            {/* The shared editor shell every other dialog in the app writes into:
                `entity-editor` carries the field, `modal-actions` the buttons,
                `form-error` the refusal. */}
            <Modal
                open={writing !== null}
                onClose={() => setWriting(null)}
                title={writing?.lost ? t.sessions.writeFragment : t.sessions.correctLine}
            >
                <form
                    className="entity-editor"
                    onSubmit={async event => {
                        event.preventDefault();
                        if (writing && await saveManualTranscription(
                            writing.filename!, draft.trim(), writing.lost ? null : writing.offsetStart,
                        )) {
                            setWriting(null);
                            setDraft('');
                        }
                    }}
                >
                    <label>
                        <span>{writing?.lost ? t.sessions.writeFragment : t.sessions.correctLine}</span>
                        <textarea
                            rows={4}
                            autoFocus
                            value={draft}
                            placeholder={t.sessions.writeFragmentPlaceholder}
                            onChange={event => setDraft(event.target.value)}
                        />
                    </label>
                    {mutationError && <p role="alert" className="form-error">{mutationError}</p>}
                    <div className="modal-actions">
                        <button type="button" onClick={() => setWriting(null)}>
                            {t.sessions.writeFragmentCancel}
                        </button>
                        <button type="submit" disabled={busy || !draft.trim()}>
                            {t.sessions.writeFragmentSave}
                        </button>
                    </div>
                </form>
            </Modal>

            <ConfirmModal
                open={pendingFragment !== null}
                title={t.sessions.deleteFragmentTitle}
                question={t.sessions.deleteFragmentQuestion}
                consequences={t.sessions.deleteFragmentConsequences}
                busy={busy}
                error={mutationError}
                confirmLabel={t.sessions.deleteFragment}
                busyLabel={t.crud.deleting}
                onConfirm={async () => {
                    if (pendingFragment && await deleteFragment(pendingFragment)) setPendingFragment(null);
                }}
                onClose={() => setPendingFragment(null)}
            />

            <ConfirmModal
                open={purging}
                title={t.sessions.deleteAllSuspectTitle}
                question={t.sessions.deleteAllSuspectQuestion(suspectCount)}
                consequences={t.sessions.deleteFragmentConsequences}
                busy={busy}
                error={mutationError}
                confirmLabel={t.sessions.deleteAllSuspect}
                busyLabel={t.crud.deleting}
                onConfirm={async () => { if (await deleteSuspectFragments()) setPurging(false); }}
                onClose={() => setPurging(false)}
            />
        </article>
    );
}

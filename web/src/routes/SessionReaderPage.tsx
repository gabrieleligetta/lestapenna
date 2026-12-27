import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
    type CSSProperties,
    type MouseEvent,
    type PointerEvent as ReactPointerEvent,
    type ReactNode,
    type RefObject,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { apiFetch } from '../api/client';
import { useSessionDetail, useSessionProcessingStatus } from '../api/hooks';
import type { SessionDetail, SessionParticipant, SessionRef, SessionSummary } from '../api/types';
import { ErrorState, Loading } from '../components/StateViews';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { useLocale, useT } from '../i18n';
import type { Messages } from '../i18n/messages';
import './sessions.css';
import { StatusBadge } from '../components/StatusBadge';
import { Icon } from '../components/icons';
import { formatSessionTimestamp } from './sessionPresentation';
import { EntityThumbnail } from '../components/EntityMedia';
import { entityImageFrom } from '../components/entityMediaModel';
import { InventoryNameCell } from '../components/InventoryNameCell';
import { SessionProcessingStatus } from '../components/SessionProcessingStatus';
import { AudioPlayer } from '../components/AudioPlayer';

/**
 * A speaker in the list of who was there.
 *
 * A link only when a sheet answers to the name in the recording. Somebody whose
 * character was never written down — or whose name was typed once and never
 * turned into a sheet — is still a person who spoke, so they are listed; they
 * just have nowhere to go.
 */
function ParticipantLink({ base, participant }: {
    base: string;
    participant: SessionParticipant;
}) {
    const label = (
        <span className="inline-reference">
            <EntityThumbnail image={participant.image} icon="characters" shape="portrait" />
            <span>{participant.characterName ?? participant.userId}</span>
        </span>
    );
    return participant.characterShortId
        ? <Link to={`${base}/characters/${participant.characterShortId}`}>{label}</Link>
        : label;
}

/**
 * What a session-step link says out loud: the ordinal, so the control names the
 * unit it moves by, and the title, so the reader knows where it leads.
 */
function SessionStepLabel({ session, t }: { session: SessionSummary; t: Messages }) {
    return (
        <span className="session-shelf__label">
            {session.session_number != null && (
                <span className="session-shelf__ordinal">{t.sessions.sessionNumber(session.session_number)}</span>
            )}
            <span className="session-shelf__title">{session.title ?? t.sessions.untitled}</span>
        </span>
    );
}

/** Who was at the table, as the frontispiece's facing plate or as an appendix. */
function ParticipantList({ base, participants, t }: {
    base: string;
    participants: SessionParticipant[];
    t: Messages;
}) {
    return (
        <>
            <h2>{t.sessions.participants}</h2>
            <ul>
                {participants.map((participant) => (
                    <li key={participant.userId}>
                        {/* To the character they played that evening, which may
                            not be the one that player has now: a chronicle
                            points at who was there. */}
                        <ParticipantLink base={base} participant={participant} />
                    </li>
                ))}
            </ul>
        </>
    );
}

type TurnDirection = 'previous' | 'next';

const DRAG_COMMIT_THRESHOLD = 0.32;
const DRAG_MOVE_THRESHOLD = 6;
/** Silence that ends a gesture of the wheel, and the travel that makes one a page. */
const WHEEL_QUIET_MS = 150;
const WHEEL_TURN_PX = 30;
/** Must match the `transition: transform` duration of .session-diary-leaf. The
 *  spread underneath is swapped at half of it, while the turning sheet stands
 *  edge-on and hides the change. Paper has weight: under about half a second
 *  the sheet reads as a card being flipped rather than a page being turned. */
const LEAF_TURN_MS = 460;

/** What the browser's own column layout told us about this diary. `step` is
 *  how far to scroll for one spread, `columns` the total page count. All zero
 *  until the container has real layout (first paint, or a test environment
 *  with none) — a one-page diary showing everything, which is also why tests
 *  never see content hidden off in a column they can't reach. */
interface DiaryMetrics {
    step: number;
    columns: number;
    perSpread: number;
}

const SINGLE_PAGE: DiaryMetrics = { step: 0, columns: 1, perSpread: 1 };

function Narrative({ text }: { text: string }) {
    const paragraphs = text.split(/\n\s*\n/).filter(Boolean);
    return (
        <div className="session-narrative">
            {paragraphs.map((paragraph, index) => (
                <p key={index}>{paragraph}</p>
            ))}
        </div>
    );
}

function ReferenceList<T extends SessionRef>({
    title,
    items,
    children,
    href,
}: {
    title: string;
    items: T[];
    children: (item: T) => ReactNode;
    href: (item: T) => string | null;
}) {
    if (items.length === 0) return null;
    return (
        <section className="session-reference-group">
            <h3>{title}</h3>
            <ul>
                {items.map((item, index) => {
                    const to = href(item);
                    return <li key={`${item.short_id ?? 'reference'}-${index}`}>{to ? <Link to={to}>{children(item)}</Link> : children(item)}</li>;
                })}
            </ul>
        </section>
    );
}

/** An entity's name, linked to its page when the server resolved which record it is. */
function NamedLink({ to, name }: { to: string | null; name: string }) {
    return to ? <Link to={to}><strong>{name}</strong></Link> : <strong>{name}</strong>;
}

function formatSigned(value: number | null | undefined): string {
    const safe = value ?? 0;
    return safe > 0 ? `+${safe}` : `${safe}`;
}

/** The whole session in reading order, as one continuous flow. Nothing here is
 *  split into pages by hand: this lives inside a CSS multi-column box, and the
 *  browser fragments it into pages by itself — including mid-paragraph, which
 *  is exactly what no hand-rolled packer could do. */
function DiaryContent({
    session,
    campaignId,
    base,
    t,
    locale,
    titleRef,
    indexUrl,
    onFollowNext,
}: {
    session: SessionDetail;
    campaignId: string;
    base: string;
    t: Messages;
    locale: string;
    titleRef: RefObject<HTMLHeadingElement | null>;
    indexUrl: string;
    onFollowNext: (event: MouseEvent<HTMLAnchorElement>, target: SessionSummary) => void;
}) {
    // Asked for only while this session has no chronicle, so a published
    // evening never pays for the request.
    const { data: progress } = useSessionProcessingStatus(campaignId, session.session_id, !session.narrative);
    const title = session.title ?? t.sessions.untitled;
    const timestamp = session.start_time < 100_000_000_000 ? session.start_time * 1_000 : session.start_time;
    const brief = (session.brief ?? '').split(/\n\s*\n/).filter(Boolean);

    // The wider world — the same faction/growth/alignment/event facts already
    // shown in the Discord publish and the recap email.
    const reputationChanges = (session.factionUpdates ?? []).filter((faction) => faction.reputation_value != null);
    const characterGrowth = session.characterGrowth ?? [];
    const partyAlignmentChange = session.partyAlignmentChange ?? null;
    const worldEvents = session.worldEvents ?? [];
    const npcEvents = session.npcEvents ?? [];
    const artifacts = session.artifacts ?? [];
    const artifactEvents = session.artifactEvents ?? [];
    const participants = session.participants ?? [];
    const nextSession = session.navigation?.next ?? null;
    const npcs = session.npcsEncountered ?? [];
    const quests = session.quests ?? [];
    const inventory = session.inventory ?? [];
    const bestiary = session.bestiary ?? [];
    const travels = session.travels ?? [];
    const notes = session.notes ?? [];
    const audioUrl = `/api/v1/campaigns/${encodeURIComponent(campaignId)}/sessions/${encodeURIComponent(session.session_id)}/audio`;
    const audioStatusId = `session-audio-status-${session.session_id}`;

    return (
        <>
            {/* Opens the book the way a printed one opens: a blank verso, and
                the title page alone on the recto. Desktop only — on a
                single-page reader it would just be a wasted page. The cast was
                tried on that verso and the empty leaf reads better: the pause
                before the title is the gesture, and filling it spends it. */}
            <div className="session-diary-opening" aria-hidden="true" />

            <header className="session-page-header">
                <p className="sessions-eyebrow">
                    {session.session_number == null ? t.sessions.eyebrow : t.sessions.sessionNumber(session.session_number)}
                </p>
                <h1 ref={titleRef} tabIndex={-1}>{title}</h1>
                <time dateTime={new Date(timestamp).toISOString()}>
                    {formatSessionTimestamp(session.start_time, locale)}
                </time>
            </header>

            {brief.length > 0 && (
                <section className="session-brief">
                    <h2>{t.sessions.brief}</h2>
                    {brief.map((paragraph, index) => <p key={index}>{paragraph}</p>)}
                </section>
            )}

            {session.narrative ? (
                <section className="session-chronicle">
                    <h2>{t.sessions.chronicle}</h2>
                    <Narrative text={session.narrative} />
                </section>
            ) : (
                /* Without this the reader turns the title page expecting the
                   story and lands on the faction reputations, with nothing
                   anywhere saying the chronicle has not been written yet. */
                <section className="session-chronicle session-chronicle--awaited">
                    <h2>{t.sessions.chronicle}</h2>
                    <p>{t.sessions.chronicleAwaited}</p>
                    {session.media?.transcriptAvailable && (
                        <p>
                            <Link to={`${base}/sessions/${session.session_id}/transcript`}>
                                {t.sessions.transcript}
                            </Link>
                        </p>
                    )}
                    {/* Where the evening actually stands, and what can be done
                        about it: the counts, the way to the fragments nobody
                        could read, and the button that starts the pipeline
                        again. It is the same panel an unreachable session shows,
                        put where the table goes looking — the diary. */}
                    {(progress?.phase || progress?.automaticResume) && progress?.phase !== 'DONE' && (
                        <SessionProcessingStatus
                            campaignId={campaignId}
                            sessionId={session.session_id}
                            data={progress}
                        />
                    )}
                </section>
            )}

            {(reputationChanges.length > 0 || characterGrowth.length > 0 || partyAlignmentChange || worldEvents.length > 0 || npcEvents.length > 0) && (
                <section className="session-support-section">
                    <h2>{t.sessions.worldAndFactions}</h2>
                    {reputationChanges.length > 0 && (
                        <section className="session-reference-group">
                            <h3>{t.sessions.reputationChanges}</h3>
                            <ul className="session-event-list">
                                {reputationChanges.map((faction, index) => (
                                    <li key={`${faction.short_id ?? faction.name}-${index}`}>
                                        <span className={`session-reputation-delta${(faction.reputation_value ?? 0) >= 0 ? ' is-positive' : ' is-negative'}`}>
                                            {formatSigned(faction.reputation_value)}
                                        </span>{' '}
                                        <NamedLink to={faction.short_id ? `${base}/factions/${faction.short_id}` : null} name={faction.name} />
                                        {faction.reputation_reason && <span className="session-muted"> — {faction.reputation_reason}</span>}
                                    </li>
                                ))}
                            </ul>
                        </section>
                    )}
                    {partyAlignmentChange && (
                        <section className="session-reference-group">
                            <h3>{t.sessions.partyAlignment}</h3>
                            <p className="session-alignment-shift">
                                <span>{t.align.moral} {formatSigned(partyAlignmentChange.moral_impact)}</span>
                                <span>{t.align.ethical} {formatSigned(partyAlignmentChange.ethical_impact)}</span>
                            </p>
                            <p className="session-muted">{partyAlignmentChange.reason}</p>
                        </section>
                    )}
                    {characterGrowth.length > 0 && (
                        <section className="session-reference-group">
                            <h3>{t.sessions.characterGrowth}</h3>
                            <ul className="session-event-list">
                                {characterGrowth.map((growth, index) => (
                                    <li key={`${growth.short_id ?? growth.name}-${index}`}>
                                        <NamedLink to={growth.short_id ? `${base}/characters/${growth.short_id}` : null} name={growth.name} /> — {growth.event}
                                    </li>
                                ))}
                            </ul>
                        </section>
                    )}
                    {npcEvents.length > 0 && (
                        <section className="session-reference-group">
                            <h3>{t.sessions.npcMoments}</h3>
                            <ul className="session-event-list">
                                {npcEvents.map((event, index) => (
                                    <li key={`${event.short_id ?? event.name}-${index}`}>
                                        <NamedLink to={event.short_id ? `${base}/npcs/${event.short_id}` : null} name={event.name} /> — {event.event}
                                    </li>
                                ))}
                            </ul>
                        </section>
                    )}
                    {worldEvents.length > 0 && (
                        <section className="session-reference-group">
                            <h3>{t.sessions.worldEvents}</h3>
                            <ul className="session-event-list">
                                {worldEvents.map((event, index) => <li key={index}>{event.event}</li>)}
                            </ul>
                        </section>
                    )}
                </section>
            )}

            {(artifacts.length > 0 || artifactEvents.length > 0) && (
                <section className="session-support-section">
                    <h2>{t.entities.artifacts}</h2>
                    {artifacts.length > 0 && (
                        <ul className="session-event-list">
                            {artifacts.map((artifact, index) => (
                                <li key={`${artifact.short_id ?? artifact.name}-${index}`}>
                                    <NamedLink to={artifact.short_id ? `${base}/artifacts/${artifact.short_id}` : null} name={artifact.name} />
                                    {artifact.description && <span className="session-muted"> — {artifact.description}</span>}
                                </li>
                            ))}
                        </ul>
                    )}
                    {artifactEvents.length > 0 && (
                        <section className="session-reference-group">
                            <h3>{t.sessions.artifactEvents}</h3>
                            <ul className="session-event-list">
                                {artifactEvents.map((event, index) => (
                                    <li key={`${event.short_id ?? event.name}-${index}`}>
                                        <NamedLink to={event.short_id ? `${base}/artifacts/${event.short_id}` : null} name={event.name} /> — {event.event}
                                    </li>
                                ))}
                            </ul>
                        </section>
                    )}
                </section>
            )}

            {participants.length > 0 && (
                <section className="session-reference-group session-support-section">
                    <ParticipantList base={base} participants={participants} t={t} />
                </section>
            )}

            {(npcs.length > 0 || quests.length > 0 || inventory.length > 0 || bestiary.length > 0 || travels.length > 0) && (
                <section className="session-support-section">
                    <h2>{t.sessions.references}</h2>
                    <div className="session-reference-grid">
                        <ReferenceList
                            title={t.entities.npcs}
                            items={npcs}
                            href={(npc) => (npc.short_id ? `${base}/npcs/${npc.short_id}` : null)}
                        >
                            {(npc) => (
                                <span className="inline-reference">
                                    <EntityThumbnail image={entityImageFrom(npc.image)} icon="npcs" shape="portrait" />
                                    <span>{npc.name}</span>
                                </span>
                            )}
                        </ReferenceList>
                        <ReferenceList
                            title={t.entities.quests}
                            items={quests}
                            href={(quest) => (quest.short_id ? `${base}/quests/${quest.short_id}` : null)}
                        >
                            {(quest) => (
                                <span className="inline-reference">
                                    <span>{quest.title}</span>
                                    <StatusBadge status={quest.status} />
                                </span>
                            )}
                        </ReferenceList>
                        <ReferenceList
                            title={t.entities.inventory}
                            items={inventory}
                            href={(item) => (item.short_id ? `${base}/inventory/${item.short_id}` : null)}
                        >
                            {(item) => (
                                <span className="inline-reference">
                                    <InventoryNameCell row={item} />
                                    <span>×{item.quantity}</span>
                                </span>
                            )}
                        </ReferenceList>
                        <ReferenceList
                            title={t.entities.bestiary}
                            items={bestiary}
                            href={(creature) => (creature.short_id ? `${base}/bestiary/${creature.short_id}` : null)}
                        >
                            {(creature) => creature.name}
                        </ReferenceList>
                        {travels.length > 0 && (
                            <section className="session-reference-group">
                                <h3>{t.entities.locations}</h3>
                                <ul>
                                    {travels.map((travel, index) => (
                                        <li key={`${travel.timestamp}-${index}`}>
                                            {travel.macro_location} · {travel.micro_location}
                                        </li>
                                    ))}
                                </ul>
                            </section>
                        )}
                    </div>
                </section>
            )}

            {notes.length > 0 && (
                <section className="session-support-section">
                    <h2>{t.sessions.notes}</h2>
                    <ul className="session-note-list">
                        {notes.map((note) => (
                            <li key={note.id}>
                                <p>{note.content}</p>
                                <time>{formatSessionTimestamp(note.timestamp, locale, true)}</time>
                            </li>
                        ))}
                    </ul>
                </section>
            )}

            {session.media && (
                <section className="session-support-section session-media">
                    <h2>{t.sessions.media}</h2>
                    <div className="session-media__actions">
                        <div
                            className={`session-audio-player${session.media.audioAvailable ? '' : ' session-audio-player--unavailable'}`}
                        >
                            <AudioPlayer
                                src={session.media.audioAvailable ? audioUrl : undefined}
                                preload="metadata"
                                ariaLabel={t.sessions.audio}
                                ariaDescribedBy={session.media.audioAvailable ? undefined : audioStatusId}
                                labels={{
                                    play: t.sessions.playRecording,
                                    pause: t.sessions.pauseRecording,
                                    position: t.sessions.recordingPosition,
                                }}
                            />
                            {!session.media.audioAvailable && (
                                <p id={audioStatusId} className="session-audio-player__status">
                                    {t.sessions.audioUnavailable}
                                </p>
                            )}
                        </div>
                        {session.media.audioAvailable && (
                            // Same URL the player streams, asked for as a file: the endpoint
                            // is behind this login, which is what `$scarica`'s signed link
                            // was not — that one opened for whoever it was forwarded to.
                            <a
                                className="session-media-button"
                                href={audioUrl}
                                download
                            >
                                <Icon name="download" />
                                {t.sessions.downloadRecording}
                            </a>
                        )}
                        {session.media.transcriptAvailable && (
                            <Link
                                className="session-media-button"
                                to={`${base}/sessions/${session.session_id}/transcript`}
                            >
                                <Icon name="generic" />
                                {t.sessions.showTranscript}
                            </Link>
                        )}
                    </div>
                </section>
            )}

            {/* The colophon. A chronicle used to end on a greyed-out arrow with
                half a page of blank paper under it, and the way on to the next
                session 700px away at the top of the screen — the flattest
                moment in the reader, at the point a player most wants to keep
                going. */}
            <section className="session-colophon">
                <p className="session-colophon__end">
                    {session.session_number == null
                        ? t.sessions.eyebrow
                        : t.sessions.sessionEnd(session.session_number)}
                </p>
                {nextSession ? (
                    <Link
                        className="session-colophon__next"
                        to={`${indexUrl}/${nextSession.session_id}`}
                        onClick={(event) => onFollowNext(event, nextSession)}
                    >
                        {t.sessions.continuesIn}
                        <span className="session-colophon__title">
                            {nextSession.title ?? t.sessions.untitled}
                        </span>
                        <Icon name="arrowRight" />
                    </Link>
                ) : (
                    <p className="session-colophon__closing">{t.sessions.endOfChronicle}</p>
                )}
            </section>
        </>
    );
}

interface DiarySection {
    label: string;
    spread: number;
}

interface TurnState {
    id: number;
    direction: TurnDirection;
    angle: number;
    dragging: boolean;
}

interface DragTracker {
    startX: number;
    direction: TurnDirection;
    width: number;
    started: boolean;
}

/**
 * The diary itself: one session's content poured into a CSS multi-column box
 * and read a spread at a time, flipped by dragging a page or clicking/tapping
 * its left or right half.
 *
 * The browser does the pagination. The content is laid out once, in columns as
 * wide as a page and as tall as one, which overflow horizontally; turning a
 * page is `scrollLeft`. That is why nothing here measures block heights or
 * packs pages: the engine that already knows how to fragment a paragraph
 * across two pages is the one doing it.
 *
 * Cross-session navigation (the outer arrows) is a separate, unrelated layer
 * handled by the parent — this only turns pages within the open session.
 */
function SessionDiary({
    session,
    campaignId,
    base,
    reducedMotion,
    titleRef,
    indexUrl,
    onFollowNext,
}: {
    session: SessionDetail;
    campaignId: string;
    base: string;
    reducedMotion: boolean;
    titleRef: RefObject<HTMLHeadingElement | null>;
    indexUrl: string;
    onFollowNext: (event: MouseEvent<HTMLAnchorElement>, target: SessionSummary) => void;
}) {
    const { locale } = useLocale();
    const t = useT();
    const title = session.title ?? t.sessions.untitled;

    const pagesRef = useRef<HTMLDivElement>(null);
    const columnsRef = useRef<HTMLDivElement>(null);
    const wheelRef = useRef({ at: 0, travel: 0, turning: false });
    const leafRef = useRef<HTMLDivElement>(null);
    const frontRef = useRef<HTMLDivElement>(null);
    const backRef = useRef<HTMLDivElement>(null);
    const stillRef = useRef<HTMLDivElement>(null);
    const [metrics, setMetrics] = useState<DiaryMetrics>(SINGLE_PAGE);
    /** Whether the book ends on a blank leaf. Both a ref and state: the
     *  measurement reads it to know what it is looking at, the render draws it. */
    const closing = useRef(false);
    const [closingLeaf, setClosingLeaf] = useState(false);
    const [spread, setSpread] = useState(0);
    const [turn, setTurn] = useState<TurnState | null>(null);
    const pointerRef = useRef<DragTracker | null>(null);
    const turnId = useRef(0);
    const turnTimers = useRef<number[]>([]);

    // The only measurement left, and the browser hands it over: how many
    // columns it split the content into, and how far one spread is. Zero width
    // means nothing has been laid out yet (first paint, or a test environment
    // with no layout at all) — the diary then stays a single page holding
    // everything, which is a truthful fallback rather than a guess.
    useLayoutEffect(() => {
        const el = columnsRef.current;
        if (!el) return;
        const measure = () => {
            const width = el.clientWidth;
            if (width <= 0) {
                setMetrics(SINGLE_PAGE);
                return;
            }
            const style = window.getComputedStyle(el);
            const gap = Number.parseFloat(style.columnGap) || 0;
            const perSpread = Number.parseInt(style.columnCount, 10) || 1;
            const step = width + gap;
            // One column's pitch is step / perSpread; the last column has no
            // trailing gap, hence the + gap before dividing.
            const total = Math.max(1, Math.round((el.scrollWidth + gap) / (step / perSpread)));
            // The closing blank is scaffolding, not a page, so it is subtracted
            // before anything is decided from the count — which is also what
            // keeps this from oscillating: what it is decided from never
            // includes what the decision adds.
            const columns = Math.max(1, total - (closing.current ? 1 : 0));
            // A chronicle that ends on a recto has nothing to face it, and the
            // book cannot scroll to a spread that is half past its own content:
            // it stops short, and the reader is shown the second-to-last page
            // twice. A blank leaf to close on is what a printed book does too.
            const needsClosing = perSpread > 1 && columns % perSpread !== 0;
            if (needsClosing !== closing.current) {
                closing.current = needsClosing;
                setClosingLeaf(needsClosing);
            }
            setMetrics({ step, columns, perSpread });
        };
        measure();
        if (typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(measure);
        observer.observe(el);
        return () => observer.disconnect();
    }, [session]);

    const spreads = Math.max(1, Math.ceil(metrics.columns / metrics.perSpread));

    // The contents. The section headings are already in the flow, so the book
    // is asked where it put them rather than told: each h2's offset inside the
    // column flow, divided by the pitch of a spread. Re-read whenever the
    // browser re-fragments, because a resize moves every one of them.
    const [sections, setSections] = useState<DiarySection[]>([]);
    useLayoutEffect(() => {
        const el = columnsRef.current;
        if (!el || metrics.step <= 0) {
            setSections([]);
            return;
        }
        // Absolute position in the flow, not on screen: a rect is measured from
        // wherever the book is currently scrolled, so the scroll has to be added
        // back in rather than folded into the origin.
        const origin = el.getBoundingClientRect().left;
        setSections(Array.from(el.querySelectorAll('h2')).map((heading) => ({
            label: heading.textContent ?? '',
            spread: Math.max(0, Math.round((heading.getBoundingClientRect().left - origin + el.scrollLeft) / metrics.step)),
        })));
    }, [metrics, session]);

    // The one the reader is looking at: the last that has already begun. It is
    // the running head as much as it is the control — on page seven nothing
    // else said which part of the evening this was.
    const currentSection = sections.reduce(
        (best, section, index) => (section.spread <= spread ? index : best),
        -1,
    );
    const canNext = spread + 1 < spreads;
    const canPrevious = spread > 0;

    useEffect(() => {
        setSpread(0);
        setTurn(null);
    }, [session.session_id]);

    useEffect(() => {
        setSpread((current) => Math.min(current, spreads - 1));
    }, [spreads]);

    // Showing a spread is a scroll, so the column layout stays untouched and
    // the browser keeps every page exactly one page tall.
    useLayoutEffect(() => {
        const el = columnsRef.current;
        if (el) el.scrollLeft = spread * metrics.step;
    }, [spread, metrics.step]);

    /**
     * The two faces of the turning sheet, each a window onto a copy of the same
     * flow. A page that goes blank the moment it is picked up is the one thing
     * a book never does, and the leaf used to be exactly that: two empty sheets
     * of paper over the text.
     *
     * A copy, not a second render: the browser has already fragmented this
     * content once, and an identical box fragments it identically — so column
     * *n* of the copy is column *n* of the book, and a face is that column
     * scrolled to the face's own edge. A React copy would instead mount a
     * second audio player and a second set of links, and pay a reconciliation
     * for every turn.
     */
    const copyFlowInto = useCallback((refresh: boolean) => {
        const el = columnsRef.current;
        if (!el || metrics.step <= 0) return;
        for (const face of [frontRef.current, backRef.current, stillRef.current]) {
            // `refresh` renews the copies that exist; otherwise this only fills
            // the sheets that have none. A reader who never turns a page never
            // pays for a copy, and until then the chronicle is in the document
            // exactly once.
            if (!face || (refresh ? !face.firstElementChild : !!face.firstElementChild)) continue;
            // Copied through a document with no browsing context, which is the
            // only place a copy is inert: a plain cloneNode starts the media
            // load the moment the copy exists, so dropping the <audio> after
            // the fact is too late and each sheet fetched the recording again —
            // three requests for it on the first turn of every session, paid on
            // the table's own bucket. Here nothing loads until it is brought
            // back, and by then the player is gone. An <audio> without controls
            // draws nothing, so dropping it cannot move a single line; the ids
            // would otherwise be duplicates of the real page's.
            const inert = document.implementation.createHTMLDocument('');
            const quiet = inert.importNode(el, true) as HTMLElement;
            for (const node of quiet.querySelectorAll('audio, video')) node.remove();
            for (const node of quiet.querySelectorAll('[id]')) node.removeAttribute('id');
            const copy = document.importNode(quiet, true) as HTMLElement;
            copy.style.width = `${el.clientWidth}px`;
            copy.style.height = `${el.clientHeight}px`;
            face.replaceChildren(copy);
        }
    }, [metrics]);

    useLayoutEffect(() => copyFlowInto(true), [session, copyFlowInto]);

    /** Points each face at the column it has to carry: the one being lifted on
     *  the front, the one that lands in its place on the back. Called once, as
     *  the turn starts — from there the faces hold still and the book moves
     *  underneath them. */
    const dressLeaf = (direction: TurnDirection, from: number) => {
        const el = columnsRef.current;
        const leaf = leafRef.current;
        const book = leaf?.offsetParent as HTMLElement | null;
        if (!el || !leaf || !book || metrics.step <= 0) return;
        copyFlowInto(false);
        const paper = el.getBoundingClientRect();
        const frame = book.getBoundingClientRect();
        // The sheet's own box, from the number that already says how the book
        // is open rather than from the leaf's rect: it is still wearing the
        // angle the last turn left it, and its direction class arrives with the
        // render after this one.
        const width = frame.width / metrics.perSpread;
        const hinged = direction === 'next' ? frame.width - width : 0;
        // Where the sheet comes to rest: its box mirrored through the hinge. On
        // a two-page spread that is the other half of the book, which is where
        // the back of a turned page belongs.
        const landing = direction === 'next' ? hinged - width : hinged + width;
        const top = paper.top - frame.top;
        const place = (face: HTMLDivElement | null, left: number, spreadIndex: number) => {
            const copy = face?.firstElementChild as HTMLElement | null;
            if (!copy) return;
            copy.style.left = `${paper.left - frame.left - left}px`;
            copy.style.top = `${top}px`;
            copy.scrollLeft = spreadIndex * metrics.step;
        };
        place(frontRef.current, hinged, from);
        place(backRef.current, landing, from + (direction === 'next' ? 1 : -1));
        // The page the sheet is about to come down on, held as it was: the book
        // underneath has already moved on, and without this the reader would
        // watch the destination arrive before the page that carries it.
        const still = stillRef.current;
        if (still) {
            still.style.left = `${landing}px`;
            still.style.width = `${width}px`;
            place(still, landing, from);
        }
    };

    /** Whether the spread underneath has already been swapped for the one the
     *  live turn lands on. A ref, not state: it is read and written from timers
     *  and pointer handlers, and a state updater must never have the side
     *  effect of moving the spread — React is free to run one more than once.
     */
    const swapped = useRef(false);

    /** Whether the held page is still lying on the half the sheet is heading
     *  for. It comes away the moment the sheet passes edge-on and takes over
     *  covering it. */
    const [held, setHeld] = useState(false);

    /** Swaps the spread under the sheet, at most once per turn and reversibly:
     *  let go before the sheet has committed and the book comes back with you. */
    const swapTo = (direction: TurnDirection, shouldSwap: boolean) => {
        if (shouldSwap === swapped.current) return;
        swapped.current = shouldSwap;
        const forward = direction === 'next' ? 1 : -1;
        setSpread((current) => current + (shouldSwap ? forward : -forward));
    };

    const clearTurnTimers = () => {
        for (const timer of turnTimers.current) window.clearTimeout(timer);
        turnTimers.current = [];
    };

    useEffect(() => clearTurnTimers, []);

    /**
     * Runs the sheet's clock for the rest of a turn: land it, and only then let
     * go of the page it came down on. A turn given up on instead reverts the
     * book as it passes edge-on — the sheet falling back is itself the cover.
     *
     * On a timer, deliberately, and not on the leaf's `transitionend`: the CSS
     * transition is the only thing animating and it can simply not run — a
     * backgrounded tab gets no frames, so the angle never leaves 0 and the
     * event never comes. Waiting for it left the reader locked on a page with
     * the arrows disabled and a sheet frozen mid-air, which is exactly what
     * this hit in production.
     */
    const settleTurn = (id: number, direction: TurnDirection, commit: boolean, fromProgress: number) => {
        clearTurnTimers();
        // The transition always restarts from wherever the sheet is now, so it
        // is LEAF_TURN_MS to the end whatever fraction is left to travel.
        const span = commit ? 1 - fromProgress : fromProgress;
        const crossing = span > 0 ? LEAF_TURN_MS * Math.max(0, (commit ? 0.5 - fromProgress : fromProgress - 0.5) / span) : 0;
        turnTimers.current.push(
            window.setTimeout(() => {
                if (turnId.current !== id) return;
                swapTo(direction, commit);
                // Given up on: the book goes back, so the page being protected
                // is the one the book itself is showing again.
                if (!commit) setHeld(false);
            }, crossing),
            window.setTimeout(() => {
                if (turnId.current !== id) return;
                swapTo(direction, commit);
                setHeld(false);
                setTurn(null);
            }, LEAF_TURN_MS),
        );
    };

    const beginTurn = (direction: TurnDirection) => {
        if (direction === 'next' ? !canNext : !canPrevious) return;
        if (reducedMotion) {
            setSpread((current) => current + (direction === 'next' ? 1 : -1));
            return;
        }
        if (turn) {
            // The reader is ahead of the paper. A press used to be dropped on
            // the floor for the length of a turn, which is half a second of a
            // book that does not answer — so the sheet lands at once and the
            // next one is dealt. The page itself is not lost: a turn moves the
            // book when it starts, so landing early costs the flourish, not the
            // page. The transition is cut by hand for that one frame, or the
            // sheet would fly back up before setting off again.
            clearTurnTimers();
            const leaf = leafRef.current;
            if (leaf) {
                leaf.style.transition = 'none';
                leaf.style.transform = 'rotateY(0deg)';
                void leaf.offsetWidth;
                leaf.style.transition = '';
            }
        }
        const id = (turnId.current += 1);
        swapped.current = false;
        dressLeaf(direction, spread);
        // The book moves first and the sheet follows it, which is the order a
        // real one works in: what you uncover is already the next page, and the
        // one you are turning is in your hand.
        swapTo(direction, true);
        setHeld(true);
        setTurn({ id, direction, angle: 0, dragging: false });
        // Two nested frames guarantee the angle-0 style has actually painted
        // before we move it — otherwise there is nothing for the transition
        // to animate from, and the page would just snap open.
        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                setTurn((current) => (current && current.id === id ? { ...current, angle: direction === 'next' ? -180 : 180 } : current));
            });
        });
        settleTurn(id, direction, true, 0);
    };

    /** Each half of the book grabs pages in its own direction — the left half
     *  always turns back, the right half always turns forward. On mobile only
     *  one page is shown at a time, so that single surface splits itself in
     *  half instead (left side of the page = back, right side = forward). */
    // Bound on every render so the handler closes over the current spread; the
    // book is a page, not a widget, so the keys work wherever focus sits —
    // except inside a control that owns them itself, the audio scrubber above all.
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
            const target = event.target as HTMLElement | null;
            // Same exclusion list the pointer handler below already uses: a
            // link or button on the page owns its own idea of what its arrow
            // keys or lack thereof mean (and a screen reader's own arrow-key
            // browse mode should reach it), so the book only claims the keys
            // when focus is on the book itself, not on an interactive control
            // sitting on it.
            if (target?.closest('a, button, audio, input, textarea, select, [contenteditable="true"]')) return;
            event.preventDefault();
            beginTurn(event.key === 'ArrowRight' ? 'next' : 'previous');
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    });

    /** One gesture of the wheel, one page — but only once the page itself has
     *  nowhere left to scroll that way, and never while it is still scrolling:
     *  what a gesture is for is settled by its first event. A gesture ends when
     *  the wheel has been quiet, which is what a trackpad's glide needs.
     *  Not `onWheel`: React listens passively, and this has to stop the scroll. */
    useEffect(() => {
        const pages = pagesRef.current;
        if (!pages) return;
        const onWheel = (event: WheelEvent) => {
            if (event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
            const forward = event.deltaY > 0;
            const gesture = wheelRef.current;
            if (event.timeStamp - gesture.at > WHEEL_QUIET_MS) {
                const reader = (pages.closest('.session-reader') ?? pages).getBoundingClientRect();
                const inView = forward ? reader.bottom <= window.innerHeight + 1 : reader.top >= -1;
                gesture.turning = inView && (forward ? canNext : canPrevious);
                gesture.travel = 0;
            }
            gesture.at = event.timeStamp;
            if (!gesture.turning) return;
            event.preventDefault();
            const before = Math.abs(gesture.travel);
            // Firefox counts a mouse wheel in lines.
            gesture.travel += event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
            if (before < WHEEL_TURN_PX && Math.abs(gesture.travel) >= WHEEL_TURN_PX) beginTurn(forward ? 'next' : 'previous');
        };
        pages.addEventListener('wheel', onWheel, { passive: false });
        return () => pages.removeEventListener('wheel', onWheel);
    });

    const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
        // A sheet already in the air is not a reason to ignore the hand: it is
        // the reader asking for the page after this one. beginTurn lands it.
        if (reducedMotion) return;
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        // Every press on the paper turns it, the second one included. Letting
        // the browser's double-click through instead — so that two clicks
        // selected a word rather than turning twice — reads as the book
        // breaking: a reader turning pages at any speed has their second click
        // swallowed and a word highlighted in its place. The first click of
        // that pair has already turned the page anyway, so the word under the
        // second one is not the word they clicked.
        const targetEl = event.target as HTMLElement;
        if (targetEl.closest('a, button, audio, input, textarea, select, [contenteditable="true"]')) return;

        const rect = event.currentTarget.getBoundingClientRect();
        const direction: TurnDirection = event.clientX - rect.left >= rect.width / 2 ? 'next' : 'previous';
        if (direction === 'next' ? !canNext : !canPrevious) return;

        pointerRef.current = { startX: event.clientX, direction, width: rect.width / metrics.perSpread, started: false };
        event.currentTarget.setPointerCapture(event.pointerId);
    };

    const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
        const drag = pointerRef.current;
        if (!drag) return;
        const deltaX = event.clientX - drag.startX;
        if (!drag.started) {
            if (Math.abs(deltaX) < DRAG_MOVE_THRESHOLD) return;
            drag.started = true;
            // Only here does the gesture become a page turn. Up to this point
            // the reader may still have been selecting a sentence — a recap
            // exists to be pasted into Discord — so the sheet suppresses
            // selection for the length of the drag and not a moment longer,
            // dropping whatever the first few pixels happened to catch.
            event.currentTarget.classList.add('is-dragging');
            window.getSelection()?.removeAllRanges();
            turnId.current += 1;
            swapped.current = false;
            clearTurnTimers();
            dressLeaf(drag.direction, spread);
        }
        const progress = Math.min(1, Math.max(0, drag.direction === 'next' ? -deltaX / drag.width : deltaX / drag.width));
        // Lifting the sheet at all uncovers the next page; the one it is about
        // to land on stays held for the whole journey.
        swapTo(drag.direction, true);
        setHeld(true);
        setTurn({
            id: turnId.current,
            direction: drag.direction,
            angle: (drag.direction === 'next' ? -180 : 180) * progress,
            dragging: true,
        });
    };

    const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
        event.currentTarget.classList.remove('is-dragging');
        const drag = pointerRef.current;
        pointerRef.current = null;
        if (!drag) return;
        if (!drag.started) {
            // No real movement happened: treat it as a plain click/tap on a
            // page half, which turns the page fully. The two or three pixels a
            // hand moves while clicking are enough for the browser to have
            // started selecting, and leaving that behind put a stray
            // highlighted letter on the page at every turn.
            window.getSelection()?.removeAllRanges();
            beginTurn(drag.direction);
            return;
        }
        const id = turnId.current;
        setTurn((current) => {
            if (!current) return null;
            const target = current.direction === 'next' ? -180 : 180;
            const progress = Math.abs(current.angle / target);
            const commit = progress >= DRAG_COMMIT_THRESHOLD;
            settleTurn(id, current.direction, commit, progress);
            return { ...current, angle: commit ? target : 0, dragging: false };
        });
    };

    const page = spread * metrics.perSpread + 1;

    return (
        <>
            {/* Before the book in the DOM, below it on screen. Reading order is
                what decides the tab order, and behind the chronicle these two
                buttons were stop 32 of 46 — unreachable without tabbing through
                every link on every page first. */}
            <nav className="session-diary-bar" aria-label={t.sessions.pageNavigation}>
                {sections.length > 1 && (
                    <label className="session-diary-sections">
                        <span className="visually-hidden">{t.sessions.jumpToSection}</span>
                        <select
                            value={currentSection}
                            onChange={(event) => {
                                // Jumping is not turning: whatever sheet was in
                                // the air comes down, and the page it was about
                                // to cover is let go of — left held, it would
                                // sit over half of wherever the reader landed.
                                clearTurnTimers();
                                turnId.current += 1;
                                setTurn(null);
                                setHeld(false);
                                setSpread(sections[Number(event.target.value)]?.spread ?? 0);
                            }}
                        >
                            <option value={-1} disabled>{t.sessions.jumpToSection}</option>
                            {sections.map((section, index) => (
                                <option key={`${section.spread}-${section.label}`} value={index}>
                                    {section.label}
                                </option>
                            ))}
                        </select>
                    </label>
                )}
                {/* Disabled says «there is nothing that way», and nothing else.
                    These used to go grey for the length of every turn as well,
                    which dropped both controls to a third of their contrast
                    twice a page — and took the keyboard's focus with them, so a
                    reader pressing the arrow lost the button they were pressing.
                    A press mid-turn is still ignored; that is beginTurn's job. */}
                <div className="session-diary-controls">
                <button
                    type="button"
                    className="session-diary-arrow"
                    onClick={() => beginTurn('previous')}
                    disabled={!canPrevious}
                    aria-label={t.sessions.previousPage}
                    aria-keyshortcuts="ArrowLeft"
                    title={t.sessions.previousPageHint}
                >
                    <Icon name="arrowLeft" />
                </button>
                <span className="session-diary-page-count" aria-live="polite">
                    {metrics.perSpread === 2 && page < metrics.columns
                        ? t.sessions.pagesOf(page, page + 1, metrics.columns)
                        : t.sessions.pageOf(page, metrics.columns)}
                </span>
                <button
                    type="button"
                    className="session-diary-arrow"
                    onClick={() => beginTurn('next')}
                    disabled={!canNext}
                    aria-label={t.sessions.nextPage}
                    aria-keyshortcuts="ArrowRight"
                    title={t.sessions.nextPageHint}
                >
                    <Icon name="arrowRight" />
                </button>
                </div>
                {/* Four of the six ways to turn a page are invisible, and a key
                    binding nobody is told about is a binding nobody uses. The
                    hint shows on the opening spread and goes away as soon as
                    the reader has turned once — which needs no dismiss button
                    and no stored preference to remember they saw it. */}
                {spread === 0 && <p className="session-diary-hint">{t.sessions.turnHint}</p>}
            </nav>
            <article className="session-book" aria-label={title}>
                <div className="session-book__left">
                    <div className="session-book-page session-book-page--left" aria-hidden="true" />
                </div>
                <div className="session-book__right">
                    <div className="session-book-page session-book-page--right" aria-hidden="true" />
                </div>
                {/* The text layer sits over both sheets of paper: one flow, two
                    columns, and the column gap doubling as the spine. */}
                <div
                    className="session-diary-pages"
                    ref={pagesRef}
                    onPointerDown={onPointerDown}
                    onPointerMove={onPointerMove}
                    onPointerUp={endDrag}
                    onPointerCancel={endDrag}
                    // The browser selects a word on the second click and a
                    // paragraph on the third, and it does so after every
                    // pointer handler here has run — so clearing it on the way
                    // up is too early. On a surface where each press turns the
                    // page, that highlight is the leftover of a gesture the
                    // book has already answered twice.
                    onClick={(event) => {
                        if (event.detail > 1) window.getSelection()?.removeAllRanges();
                    }}
                >
                    <div
                        className="session-diary-columns"
                        ref={columnsRef}
                        // Keyboard focus can pull a link from an unseen page into
                        // view; follow the book to wherever the browser scrolled.
                        onScroll={(event) => {
                            if (turn || metrics.step <= 0) return;
                            const landed = Math.round(event.currentTarget.scrollLeft / metrics.step);
                            setSpread((current) => (landed === current ? current : landed));
                        }}
                    >
                        <DiaryContent
                            session={session}
                            campaignId={campaignId}
                            base={base}
                            t={t}
                            locale={locale}
                            titleRef={titleRef}
                            indexUrl={indexUrl}
                            onFollowNext={onFollowNext}
                        />
                        {/* The blank leaf the book closes on, when the chronicle
                            would otherwise end on a page with nothing facing
                            it. Rendered only then, and never counted as a page. */}
                        {closingLeaf && <div className="session-diary-closing" aria-hidden="true" />}
                    </div>
                </div>
                {/* The page the sheet is coming down on, kept as the reader last
                    saw it while the book underneath has already turned. Only
                    where there are two pages open: on a single page there is no
                    other half to protect. */}
                {metrics.perSpread === 2 && (
                    <div
                        ref={stillRef}
                        className={`session-book-page session-diary-held${held ? ' is-held' : ''}`}
                        aria-hidden="true"
                        inert
                    />
                )}
                {/* Always in the page, hidden between turns: the two faces hold
                    a copy of the whole chronicle, and laying that out at the
                    moment the sheet starts moving is a stutter on the one frame
                    that must not have one. `--turn` is the sheet's own progress,
                    0 to 1, and the stylesheet reads the light and the fold off
                    it. */}
                <div
                    ref={leafRef}
                    className={`session-diary-leaf${turn ? ` session-diary-leaf--${turn.direction} is-turning` : ''}`}
                    style={{
                        '--turn': Math.abs((turn?.angle ?? 0) / 180),
                        transform: `rotateY(${turn?.angle ?? 0}deg)`,
                        transitionDuration: turn?.dragging ? '0ms' : undefined,
                    } as CSSProperties}
                    aria-hidden="true"
                    inert
                >
                    <div className="session-book-page session-diary-leaf__face session-diary-leaf__front" ref={frontRef} />
                    <div className="session-book-page session-diary-leaf__face session-diary-leaf__back" ref={backRef} />
                </div>
            </article>
        </>
    );
}

export function SessionReaderPage() {
    const { guildId = '', campaignId = '', sessionId = '' } = useParams();
    const { data: session, isLoading, isError, error } = useSessionDetail(campaignId, sessionId);
    // Only fetched once the published recap fails: a normal, already-published
    // session never pays for this extra request.
    const { data: processingStatus } = useSessionProcessingStatus(campaignId, sessionId, isError);
    const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const t = useT();
    const base = `/guilds/${guildId}/campaigns/${campaignId}`;
    const indexUrl = `${base}/sessions`;
    const headingRef = useRef<HTMLHeadingElement>(null);
    const lastFocusedSession = useRef(sessionId);
    const timers = useRef<number[]>([]);
    const [turning, setTurning] = useState<TurnDirection | null>(null);
    const [preparing, setPreparing] = useState(false);

    useEffect(
        () => () => {
            for (const timer of timers.current) window.clearTimeout(timer);
        },
        [],
    );

    useEffect(() => {
        if (!session || lastFocusedSession.current === session.session_id) return;
        lastFocusedSession.current = session.session_id;
        headingRef.current?.focus({ preventScroll: true });
    }, [session]);

    if (isLoading) return <Loading />;
    if (isError || !session) {
        // Not published yet is not the same as not found: this session may
        // simply still be mid-pipeline (transcribing, in a Gemini batch,
        // awaiting correction). Show that instead of a generic error when it is.
        if (processingStatus?.phase || processingStatus?.automaticResume) {
            return <SessionProcessingStatus campaignId={campaignId} sessionId={sessionId} data={processingStatus} />;
        }
        return <ErrorState error={error} />;
    }

    const navigateWithTurn = async (
        event: MouseEvent<HTMLAnchorElement>,
        target: SessionSummary,
        direction: TurnDirection,
    ) => {
        if (
            reducedMotion ||
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
        ) {
            return;
        }
        event.preventDefault();
        if (turning || preparing) return;
        setPreparing(true);
        const targetUrl = `${indexUrl}/${target.session_id}`;

        try {
            await queryClient.ensureQueryData({
                queryKey: ['campaigns', campaignId, 'sessions', target.session_id],
                queryFn: () =>
                    apiFetch<SessionDetail>(`/campaigns/${campaignId}/sessions/${target.session_id}`),
            });
        } catch {
            setPreparing(false);
            navigate(targetUrl);
            return;
        }

        setPreparing(false);
        setTurning(direction);
        timers.current.push(
            window.setTimeout(() => navigate(targetUrl), 240),
            window.setTimeout(() => setTurning(null), 480),
        );
    };

    const previous = session.navigation?.previous ?? null;
    const next = session.navigation?.next ?? null;
    const controlsDisabled = turning !== null || preparing;

    return (
        <div
            className={`session-reader${turning ? ` is-turning-${turning}` : ''}`}
            aria-busy={preparing}
        >
            {preparing && (
                <span className="visually-hidden" role="status" aria-live="polite">
                    {t.common.loading}
                </span>
            )}
            <div className="session-book-stage">
                <div className="session-book-frame">
                    <SessionDiary
                        session={session}
                        campaignId={campaignId}
                        base={base}
                        reducedMotion={reducedMotion}
                        titleRef={headingRef}
                        indexUrl={indexUrl}
                        onFollowNext={(event, target) => void navigateWithTurn(event, target, 'next')}
                    />
                    {!next && (
                        <span className="session-book__closing-edge">
                            <span className="visually-hidden">{t.sessions.endOfChronicle}</span>
                        </span>
                    )}
                    {turning && (
                        <div className={`session-turning-page session-turning-page--${turning}`} aria-hidden="true">
                            <span className="session-turning-page__front" />
                            <span className="session-turning-page__back" />
                        </div>
                    )}
                </div>
            </div>

            {/* Which chronicle you are reading is a different question from which
                page of it you are on, so the two answers never share a shape:
                named links on a shelf below the book, an unnamed page counter
                under its pages. Above it, an arrow is only ever the way back. Two bare arrows on either side of the spine could only
                be told apart by guessing. */}
            <nav className="session-shelf" aria-label={t.sessions.readerNavigation}>
                {previous ? (
                    <Link
                        className="session-shelf__step session-shelf__step--previous"
                        to={`${indexUrl}/${previous.session_id}`}
                        aria-disabled={controlsDisabled}
                        onClick={(event) => void navigateWithTurn(event, previous, 'previous')}
                    >
                        <Icon name="arrowLeft" />
                        <span className="visually-hidden">{t.sessions.previousSession}</span>
                        <SessionStepLabel session={previous} t={t} />
                    </Link>
                ) : (
                    <span className="session-shelf__step" aria-hidden="true" />
                )}

                {next ? (
                    <Link
                        className="session-shelf__step session-shelf__step--next"
                        to={`${indexUrl}/${next.session_id}`}
                        aria-disabled={controlsDisabled}
                        onClick={(event) => void navigateWithTurn(event, next, 'next')}
                    >
                        <span className="visually-hidden">{t.sessions.nextSession}</span>
                        <SessionStepLabel session={next} t={t} />
                        <Icon name="arrowRight" />
                    </Link>
                ) : (
                    <span className="session-shelf__step" aria-hidden="true" />
                )}
            </nav>
        </div>
    );
}

import {
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
    type CSSProperties,
    type KeyboardEvent,
    type MouseEvent,
    type UIEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate } from 'react-router-dom';
import type { DeckChoice, GuildSummary } from '../api/types';
import { usePrefetchGuildCampaigns } from '../api/hooks';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { useT } from '../i18n';
import { Badge } from './Badge';
import { Icon } from './icons';
import { TarotBack, deckPaletteStyle } from './tarotBacks';
import { offsetToCentre, releaseTilt, tiltHandler } from './shelfTilt';
import './GuildDeckShelf.css';

export interface GuildDeckShelfLabels {
    shelf: string;
    previous: string;
    next: string;
    manage: string;
    /** Why the mark on a deck is there: the server cannot record yet. */
    needsSetup: string;
    /** «3 campaigns», in the reader's language. */
    campaigns: (count: number) => string;
}

interface GuildDeckShelfProps {
    guilds: GuildSummary[];
    labels: GuildDeckShelfLabels;
}

/** How far a deck leans towards the pointer, in degrees. Half a card's lean: a
 *  deck is a stack of paper on a table, not a card held up to the light. */
const tiltTowardsPointer = tiltHandler(4);

/** How many cards deep a pile is drawn, however many campaigns it holds. */
const MAX_PILE = 5;

/** How many cards actually fly. Twenty campaigns is a story, not twenty cards. */
const MAX_DRAWN = 12;

/**
 * The moment inside the draw when the shelf of campaigns takes over.
 *
 * The flight itself lasts 520ms, in `GuildDeckShelf.css`; the navigation
 * happens while the cards are still in the air, because the page that arrives
 * deals them into their places and the two have to overlap or the movement
 * reads as two. `DRAW_STAGGER_MS` is shorter than the 120ms the deal uses — the
 * deal has a whole shelf to cross, the draw has half a screen and must be over
 * before the page changes — but the curve is the same one, which is what makes
 * them look like the same hand.
 */
const NAVIGATE_AT_MS = 460;
const DRAW_STAGGER_MS = 45;
const MAX_DRAW_STAGGER_MS = 270;

/** Where the shelf is placed on the table, one deck after another. */
const PLACE_STAGGER_MS = 120;
const MAX_PLACE_STAGGER_MS = 960;

interface Drawing {
    guildId: string;
    /** What the server chose its deck to look like; null fields are «you choose». */
    choice: DeckChoice | null;
    count: number;
    /** The deck's own box at the moment it was chosen, in viewport coordinates. */
    rect: DOMRect;
}

/**
 * The cards leaving the deck, drawn over the page rather than inside it.
 *
 * In a portal, and fixed: the shelf scrolls sideways, and a scroll container
 * clips on both axes — cards flying towards the middle of the screen out of a
 * box that scrolls would be cut off at its edges. Inert in every sense
 * (`aria-hidden`, no pointer events): nothing about a click may change because
 * something decorative is in the air.
 */
function DeckDraw({ drawing }: { drawing: Drawing }) {
    const { rect, count, guildId, choice } = drawing;
    const toX = Math.round(window.innerWidth / 2 - (rect.left + rect.width / 2));
    const toY = Math.round(window.innerHeight / 2 - (rect.top + rect.height / 2));

    return createPortal(
        <div
            className="guild-deck-draw"
            aria-hidden="true"
            style={
                {
                    left: `${rect.left}px`,
                    top: `${rect.top}px`,
                    width: `${rect.width}px`,
                    height: `${rect.height}px`,
                    '--draw-to-x': `${toX}px`,
                    '--draw-to-y': `${toY}px`,
                } as CSSProperties
            }
        >
            {Array.from({ length: count }, (_, index) => (
                <span
                    key={index}
                    className="guild-deck-draw__card"
                    style={
                        {
                            ...deckPaletteStyle(guildId, choice),
                            // −0.5 at the left of the fan, +0.5 at the right.
                            '--draw-spread': count > 1 ? (index / (count - 1) - 0.5).toFixed(3) : '0',
                            '--draw-delay': `${Math.min(index * DRAW_STAGGER_MS, MAX_DRAW_STAGGER_MS)}ms`,
                        } as CSSProperties
                    }
                >
                    <TarotBack seed={guildId} choice={choice} />
                </span>
            ))}
        </div>,
        document.body,
    );
}

/**
 * The servers, as the decks their campaigns are dealt from.
 *
 * Choosing a deck does not simply follow a link: it draws one card per campaign
 * the server holds, sends them towards the middle of the screen, and changes
 * page while they are still travelling — the shelf of campaigns then deals the
 * same cards into their places. The count travels with the list of servers
 * precisely so the draw can start on the click.
 */
export function GuildDeckShelf({ guilds, labels }: GuildDeckShelfProps) {
    const t = useT();
    const trackRef = useRef<HTMLOListElement>(null);
    const drawTimer = useRef<number | undefined>(undefined);
    const navigate = useNavigate();
    const prefetchCampaigns = usePrefetchGuildCampaigns();
    const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
    const [currentIndex, setCurrentIndex] = useState(0);
    const [edgePadding, setEdgePadding] = useState(0);
    // Controls appear only when the decks outgrow the shelf: two disabled arrows
    // under two decks are furniture, not navigation.
    const [overflowing, setOverflowing] = useState(false);
    const [drawing, setDrawing] = useState<Drawing | null>(null);
    const lastIndex = guilds.length - 1;

    useLayoutEffect(() => {
        const track = trackRef.current;
        if (!track || typeof ResizeObserver === 'undefined') return;

        const measure = () => {
            const items = track.querySelectorAll<HTMLElement>('[data-guild-deck]');
            if (items.length === 0) return;
            const first = items[0].getBoundingClientRect();
            const last = items[items.length - 1].getBoundingClientRect();
            // Padding moves the decks but never widens the group, so this
            // measurement is stable across the change it causes.
            const spread = last.right - first.left;
            const overflows = spread > track.clientWidth;
            setOverflowing(overflows);
            setEdgePadding(overflows ? Math.max(0, (track.clientWidth - first.width) / 2) : 0);
        };

        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(track);
        return () => observer.disconnect();
    }, [guilds.length]);

    useEffect(() => () => window.clearTimeout(drawTimer.current), []);

    const goTo = (requestedIndex: number, moveFocus = false) => {
        const nextIndex = Math.min(Math.max(requestedIndex, 0), lastIndex);
        const track = trackRef.current;
        const item = track?.querySelectorAll<HTMLElement>('[data-guild-deck]')[nextIndex];

        setCurrentIndex(nextIndex);
        if (track && item) {
            track.scrollTo?.({
                left: Math.max(0, track.scrollLeft + offsetToCentre(track, item)),
                behavior: reducedMotion ? 'auto' : 'smooth',
            });
            if (moveFocus) item.querySelector<HTMLAnchorElement>('a')?.focus();
        }
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLOListElement>) => {
        let nextIndex: number | undefined;
        if (event.key === 'ArrowLeft') nextIndex = currentIndex - 1;
        if (event.key === 'ArrowRight') nextIndex = currentIndex + 1;
        if (event.key === 'Home') nextIndex = 0;
        if (event.key === 'End') nextIndex = lastIndex;
        if (nextIndex === undefined) return;

        event.preventDefault();
        goTo(nextIndex, true);
    };

    const handleScroll = (event: UIEvent<HTMLOListElement>) => {
        const track = event.currentTarget;
        const items = Array.from(track.querySelectorAll<HTMLElement>('[data-guild-deck]'));
        if (items.length === 0) return;

        let nearestIndex = 0;
        let nearestDistance = Number.POSITIVE_INFINITY;
        items.forEach((item, index) => {
            const distance = Math.abs(offsetToCentre(track, item));
            if (distance < nearestDistance) {
                nearestDistance = distance;
                nearestIndex = index;
            }
        });
        setCurrentIndex(nearestIndex);
    };

    /**
     * Draws the hand, then goes.
     *
     * Everything here is a reason **not** to: a modified click belongs to the
     * browser (a new tab, a saved link), a reader who has asked for less motion
     * is asking for the link and nothing else, and a server with no campaigns
     * has no cards to draw. In every one of those cases the `<Link>` is left to
     * do exactly what a link does.
     */
    const drawAndGo = (event: MouseEvent<HTMLAnchorElement>, guild: GuildSummary) => {
        if (reducedMotion || guild.campaignCount <= 0 || drawing) return;
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        const stack = event.currentTarget.querySelector<HTMLElement>('.guild-deck__stack');
        if (!stack) return;

        event.preventDefault();
        setDrawing({
            guildId: guild.id,
            choice: guild.deck,
            count: Math.min(guild.campaignCount, MAX_DRAWN),
            rect: stack.getBoundingClientRect(),
        });
        drawTimer.current = window.setTimeout(
            () => navigate(`/guilds/${guild.id}/campaigns`),
            NAVIGATE_AT_MS,
        );
    };

    return (
        <section className="guild-decks" aria-label={labels.shelf}>
            <ol
                ref={trackRef}
                className="guild-decks__track"
                style={{ '--deck-edge-padding': `${edgePadding}px` } as CSSProperties}
                aria-label={labels.shelf}
                onKeyDown={handleKeyDown}
                onScroll={handleScroll}
            >
                {guilds.map((guild, index) => {
                    const pile = Math.min(Math.max(guild.campaignCount, 1), MAX_PILE);
                    const deckStyle = {
                        '--place-delay': `${Math.min(index * PLACE_STAGGER_MS, MAX_PLACE_STAGGER_MS)}ms`,
                    } as CSSProperties;

                    return (
                        <li
                            className="guild-decks__item"
                            data-guild-deck
                            key={guild.id}
                            style={deckStyle}
                            onPointerMove={tiltTowardsPointer}
                            onPointerLeave={releaseTilt}
                        >
                            <Link
                                to={`/guilds/${guild.id}/campaigns`}
                                className="guild-deck"
                                style={deckPaletteStyle(guild.id, guild.deck)}
                                aria-current={index === currentIndex ? 'true' : undefined}
                                onPointerEnter={() => prefetchCampaigns(guild.id)}
                                onFocus={() => {
                                    setCurrentIndex(index);
                                    prefetchCampaigns(guild.id);
                                }}
                                onClick={(event) => drawAndGo(event, guild)}
                            >
                                {/* A server that cannot record yet is marked on
                                    its own deck. The shelf is where somebody
                                    looks for a server, so it is where the mark
                                    has to be — a line of prose above it names
                                    servers the eye then has to match back. */}
                                {guild.needsSetup && (
                                    <span className="guild-deck__alert" title={labels.needsSetup}>
                                        <span aria-hidden="true">!</span>
                                        <span className="visually-hidden">{labels.needsSetup}</span>
                                    </span>
                                )}
                                {/* The pile: the cards under the top one are
                                    edges, and how many there are is how thick
                                    the server's deck is. */}
                                <span className="guild-deck__stack" aria-hidden="true">
                                    {Array.from({ length: pile - 1 }, (_, depth) => (
                                        <span
                                            key={depth}
                                            className="guild-deck__card"
                                            style={{ '--pile-index': pile - 1 - depth } as CSSProperties}
                                        />
                                    ))}
                                    <span
                                        className="guild-deck__card guild-deck__card--top"
                                        style={{ '--pile-index': 0 } as CSSProperties}
                                    >
                                        <TarotBack seed={guild.id} choice={guild.deck} />
                                    </span>
                                </span>
                                <span className="guild-deck__label">
                                    <span className="guild-deck__name">{guild.name}</span>
                                    {guild.canManage && <Badge tone="accent">{labels.manage}</Badge>}
                                </span>
                                <span className="guild-deck__count">
                                    {labels.campaigns(guild.campaignCount)}
                                </span>
                                {guild.resourceState && guild.resourceState !== 'healthy' && (
                                    <Badge tone={guild.resourceState === 'degraded' ? 'danger' : 'warning'}>
                                        {guild.resourceState === 'degraded' ? t.resourceProtection.degradedTitle
                                            : guild.resourceState === 'recovering' ? t.resourceProtection.recoveringTitle
                                                : t.resourceProtection.maintenanceTitle}
                                    </Badge>
                                )}
                            </Link>
                        </li>
                    );
                })}
            </ol>

            {overflowing && (
                <div className="guild-decks__controls">
                    <button
                        className="guild-decks__button"
                        type="button"
                        aria-label={labels.previous}
                        disabled={currentIndex === 0}
                        onClick={() => goTo(currentIndex - 1)}
                    >
                        <Icon name="arrowLeft" />
                    </button>
                    <output className="guild-decks__counter" aria-live="polite" aria-atomic="true">
                        {currentIndex + 1} / {guilds.length}
                    </output>
                    <button
                        className="guild-decks__button"
                        type="button"
                        aria-label={labels.next}
                        disabled={currentIndex === lastIndex}
                        onClick={() => goTo(currentIndex + 1)}
                    >
                        <Icon name="arrowRight" />
                    </button>
                </div>
            )}

            {drawing && <DeckDraw drawing={drawing} />}
        </section>
    );
}

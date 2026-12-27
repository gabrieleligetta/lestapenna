import { Fragment } from 'react';
import { Link } from 'react-router-dom';
import type { EntityRow } from '../api/types';
import { useLocale, useT } from '../i18n';
import { Icon } from './icons';
import { eventPresentation } from './eventPresentation';
import { SessionLink } from './SessionLink';

function eventDate(value: unknown, locale: string): string | null {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    const milliseconds = value < 100_000_000_000 ? value * 1_000 : value;
    return new Date(milliseconds).toLocaleDateString(locale);
}

/**
 * The chronicle, with the party's own present marked in it.
 *
 * A list of years is not a chronology until something says which of them is now:
 * «the taking of the city, year 1» reads differently at year 2 and at year 473,
 * and the page carried no answer at all. The current year lives on the campaign,
 * so it is not an event and is not stored as one — it is drawn where it falls.
 */
export function WorldTimeline({ items, base, currentYear }: {
    items: EntityRow[];
    base: string;
    currentYear?: number | null;
}) {
    const t = useT();
    const { locale } = useLocale();

    /**
     * Newest first, always — so the present belongs at the top of what it has
     * already passed.
     *
     * This list has no sort of its own: the repository reads the ledger
     * oldest-first, because that is what `$timeline` and the RAG summaries want,
     * and `campaigns.controller.ts` reverses it for the page, because a reader
     * opening it wants what just happened. Working the direction out from the
     * years on screen, as this used to, needed two different ones to tell — with
     * a single event it guessed the wrong way and put the present under the past.
     *
     * `<=` and not `<`: the events of the current year have already happened, so
     * the present comes after them, which in this order means above them.
     */
    const nowAt = currentYear == null ? -1 : items.findIndex(
        (event) => typeof event.year === 'number' && event.year <= currentYear,
    );

    const now = currentYear == null ? null : (
        <li key="now" className="world-timeline__event world-timeline__event--now">
            <div className="world-timeline__rail" aria-hidden="true">
                <span className="world-timeline__marker">
                    <Icon name="calendar" />
                </span>
            </div>
            <article className="world-timeline__card">
                <header className="world-timeline__head">
                    <span className="world-timeline__year">{currentYear}</span>
                    <span className="event-type-badge">
                        <Icon name="calendar" />
                        {t.timeline.now}
                    </span>
                </header>
                <p className="world-timeline__description">{t.timeline.nowHint}</p>
            </article>
        </li>
    );

    return (
        <ol className="world-timeline">
            {items.map((event, index) => {
                const id = event.short_id == null ? '' : String(event.short_id);
                const type = event.event_type == null ? null : String(event.event_type);
                const presentation = eventPresentation(t, type);
                const year = event.year == null ? t.timeline.unknownYear : String(event.year);
                const date = eventDate(event.timestamp, locale);
                const description = String(event.description ?? '—');
                const sessionId = event.session_id == null ? null : String(event.session_id);
                const sessionNumber = typeof event.session_number === 'number' ? event.session_number : null;

                return (
                    <Fragment key={`${id || 'event'}-${index}`}>
                    {index === nowAt && now}
                    <li className="world-timeline__event">
                        <div className="world-timeline__rail" aria-hidden="true">
                            <span className="world-timeline__marker">
                                <Icon name={presentation.icon} />
                            </span>
                        </div>
                        <article className="world-timeline__card">
                            <header className="world-timeline__head">
                                <span className="world-timeline__year">{year}</span>
                                <span className="event-type-badge">
                                    <Icon name={presentation.icon} />
                                    {presentation.label}
                                </span>
                            </header>
                            <p className="world-timeline__description">
                                {id ? <Link to={`${base}/timeline/${id}`}>{description}</Link> : description}
                            </p>
                            {(date || sessionId) && (
                                <footer className="world-timeline__meta">
                                    {date && (
                                        <span>
                                            <Icon name="calendar" />
                                            {date}
                                        </span>
                                    )}
                                    <SessionLink sessionId={sessionId} sessionNumber={sessionNumber} icon />
                                </footer>
                            )}
                        </article>
                    </li>
                    </Fragment>
                );
            })}
            {nowAt === -1 && now}
        </ol>
    );
}

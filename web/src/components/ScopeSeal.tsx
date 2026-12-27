import { useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useScopeParams } from '../hooks/useScopeParams';
import { useGuildCampaigns, useGuilds } from '../api/hooks';
import { useT } from '../i18n';
import { Icon } from './icons';
import { SearchInput } from './SearchInput';
import { tarotFace } from './tarot';
import { TarotArt } from './tarotArt';
import { TarotBack, deckPaletteStyle, paletteStyle, resolveDeck } from './tarotBacks';

/** The same six grounds the shelf deals from, so a card keeps its colour here. */
const COVER_VARIANTS = 6;

/** Past this many entries the panel earns a filter; below it, a filter is one more thing to read. */
const SEARCH_FROM = 8;

/**
 * Where you are, as the card you are holding.
 *
 * The scope used to be two unlabelled `<select>`s in the header, which is the
 * one thing in this app that only it can say — which table, which campaign —
 * said in the form of a form field, truncated, and repeated again by the
 * breadcrumb underneath. Here it is the campaign's own arcanum on its own
 * ground, struck in the server's metal, with the server named under it; before
 * a campaign is chosen it is the back of that server's deck.
 *
 * It is also the switcher: the panel opens in place, under the card, rather
 * than in a menu over the page.
 */
export function ScopeSeal({ onNavigate }: { onNavigate: () => void }) {
    const { guildId = '', campaignId = '' } = useScopeParams();
    const { pathname } = useLocation();
    const t = useT();
    const panelId = useId();
    const buttonRef = useRef<HTMLButtonElement>(null);
    const [open, setOpen] = useState(false);
    const [filter, setFilter] = useState('');

    const { data: guilds } = useGuilds();
    const { data: campaigns } = useGuildCampaigns(guildId);

    // A choice in the panel navigates, and the panel must not outlive it.
    useEffect(() => {
        setOpen(false);
        setFilter('');
    }, [pathname]);

    const guild = guilds?.find((entry) => entry.id === guildId);
    const campaign = campaigns?.find((entry) => String(entry.id) === campaignId);
    const metal = resolveDeck(guildId, guild?.deck).metal;

    /**
     * The section stays put across a switch: from the NPCs of one campaign to
     * the NPCs of the next. Changing campaign used to drop everybody on the
     * overview, which is the answer to a question nobody asked.
     */
    const section = campaignId ? pathname.split(`/campaigns/${campaignId}/`)[1]?.split('/')[0] ?? '' : '';
    const campaignPath = (id: number) =>
        `/guilds/${guildId}/campaigns/${id}${section ? `/${section}` : ''}`;

    const needle = filter.trim().toLocaleLowerCase();
    const matches = (name: string) => !needle || name.toLocaleLowerCase().includes(needle);
    const otherGuilds = (guilds ?? []).filter((entry) => entry.id !== guildId);
    const shownCampaigns = (campaigns ?? []).filter((entry) => matches(entry.name));
    const shownGuilds = otherGuilds.filter((entry) => matches(entry.name));
    const searchable = (campaigns?.length ?? 0) + otherGuilds.length >= SEARCH_FROM;

    function close() {
        setOpen(false);
        buttonRef.current?.focus();
    }

    // Escape closes the panel and stops there: below `lg` this sits inside the
    // drawer, whose own Escape would otherwise close the whole thing.
    function handleKeyDown(event: KeyboardEvent) {
        if (event.key === 'Escape' && open) {
            event.stopPropagation();
            close();
        }
    }

    const cardStyle = campaignId
        ? paletteStyle(campaign?.cardGround ?? Math.abs(Number(campaignId)) % COVER_VARIANTS, metal)
        : (deckPaletteStyle(guildId, guild?.deck) as CSSProperties);

    return (
        <div className="scope-seal" onKeyDown={handleKeyDown}>
            <button
                ref={buttonRef}
                type="button"
                className="scope-seal__current"
                aria-expanded={open}
                aria-controls={panelId}
                onClick={() => setOpen((wasOpen) => !wasOpen)}
            >
                {/* A face carries a printed border and a back does not, exactly as
                    on the shelf these are miniatures of. */}
                <span
                    className={`scope-seal__card${campaignId ? '' : ' scope-seal__card--back'}`}
                    style={cardStyle}
                    aria-hidden="true"
                >
                    {campaignId ? (
                        campaign?.coverUrl ? (
                            <img className="scope-seal__cover" src={campaign.coverUrl} alt="" />
                        ) : (
                            <TarotArt className="scope-seal__art" arcanum={tarotFace(campaign?.tarotArcanum).key} />
                        )
                    ) : (
                        <TarotBack seed={guildId} choice={guild?.deck} className="tarot-back--small" />
                    )}
                </span>
                <span className="scope-seal__text">
                    <span className="scope-seal__name">
                        {(campaignId ? campaign?.name : guild?.name) ?? '…'}
                    </span>
                    <span className="scope-seal__meta">
                        {campaignId ? guild?.name ?? '…' : t.nav.sections.server}
                    </span>
                </span>
                <span className="visually-hidden">{t.nav.switchScope}</span>
                <Icon name="chevron" className="scope-seal__chevron" />
            </button>

            <div className="scope-seal__panel" id={panelId} hidden={!open}>
                {searchable && (
                    <SearchInput id="scope-search" value={filter} onChange={setFilter} label={t.common.search} delay={0} />
                )}

                {/* Inside a campaign the server's own pages have no entry in the
                    menu, so the heading is the way back out to them. At server
                    scope the menu below already leads there, and a link here
                    would be the same word twice. */}
                {campaignId ? (
                    <Link
                        to={`/guilds/${guildId}/campaigns`}
                        className="sidebar-heading scope-seal__up"
                        onClick={onNavigate}
                    >
                        {guild?.name ?? '…'}
                    </Link>
                ) : (
                    <p className="sidebar-heading">{guild?.name ?? '…'}</p>
                )}
                <ul className="sidebar-list">
                    {shownCampaigns.map((entry) => {
                        const current = String(entry.id) === campaignId;
                        return (
                            <li key={entry.id}>
                                <Link
                                    to={campaignPath(entry.id)}
                                    className={`sidebar-link${current ? ' active' : ''}`}
                                    aria-current={current ? 'true' : undefined}
                                    onClick={onNavigate}
                                >
                                    <span className="sidebar-label">{entry.name}</span>
                                    {current && <Icon name="check" />}
                                </Link>
                            </li>
                        );
                    })}
                </ul>

                {shownGuilds.length > 0 && (
                    <>
                        <p className="sidebar-heading">{t.nav.servers}</p>
                        <ul className="sidebar-list">
                            {shownGuilds.map((entry) => (
                                <li key={entry.id}>
                                    <Link
                                        to={`/guilds/${entry.id}/campaigns`}
                                        className="sidebar-link"
                                        onClick={onNavigate}
                                    >
                                        {/* Each server's own deck back, at the size of a
                                            bullet: the shelf is how they are told apart. */}
                                        <span
                                            className="scope-seal__chip"
                                            style={deckPaletteStyle(entry.id, entry.deck)}
                                            aria-hidden="true"
                                        >
                                            <TarotBack seed={entry.id} choice={entry.deck} className="tarot-back--small" />
                                        </span>
                                        <span className="sidebar-label">{entry.name}</span>
                                    </Link>
                                </li>
                            ))}
                        </ul>
                    </>
                )}
            </div>
        </div>
    );
}

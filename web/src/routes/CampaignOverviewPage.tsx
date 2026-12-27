import { Link } from 'react-router-dom';
import { useCampaign } from '../context/CampaignContext';
import { useLocale, useT } from '../i18n';
import { StatTile } from '../components/StatTile';
import { CampaignSigil } from '../components/CampaignSigil';
import { Icon } from '../components/icons';
import type { IconName } from '../components/icons';
import { EntityThumbnail } from '../components/EntityMedia';

function sessionDate(timestamp: number): Date {
    return new Date(timestamp < 100_000_000_000 ? timestamp * 1_000 : timestamp);
}

export function CampaignOverviewPage() {
    const { guildId, campaignId, overview } = useCampaign();
    const t = useT();
    const { locale } = useLocale();

    const base = `/guilds/${guildId}/campaigns/${campaignId}`;

    /** Each counter links to the list it counts — a number you cannot click is a dead end. */
    const tiles: Array<{ to: string; value: number; label: string; icon: IconName }> = [
        { to: `${base}/sessions`, value: overview.counts.sessions, label: t.overview.counts.sessions, icon: 'sessions' },
        { to: `${base}/quests`, value: overview.counts.openQuests, label: t.overview.counts.openQuests, icon: 'quests' },
        { to: `${base}/npcs`, value: overview.counts.npcs, label: t.overview.counts.npcs, icon: 'npcs' },
        { to: `${base}/locations`, value: overview.counts.locations, label: t.overview.counts.locations, icon: 'locations' },
        { to: `${base}/factions`, value: overview.counts.factions, label: t.overview.counts.factions, icon: 'factions' },
        { to: `${base}/inventory`, value: overview.counts.inventory, label: t.overview.counts.inventory, icon: 'inventory' },
        { to: `${base}/artifacts`, value: overview.counts.artifacts, label: t.overview.counts.artifacts, icon: 'artifacts' },
        { to: `${base}/bestiary`, value: overview.counts.bestiary, label: t.overview.counts.bestiary, icon: 'bestiary' },
    ];

    return (
        <div className="campaign-overview">
            <header className="campaign-hero">
                <div className="campaign-hero-copy">
                    {/* No «CAMPAIGN» over the name: the seal at the top of the
                        sidebar says which scope this is, and the name is the
                        heading's own job. */}
                    <h1>{overview.name}</h1>
                    <div className="campaign-context" aria-label={`${t.overview.year}, ${t.overview.location}`}>
                        <span>
                            <small>{t.overview.year}</small>
                            {overview.currentYear ?? '—'}
                        </span>
                        <span>
                            <small>{t.overview.location}</small>
                            {overview.currentLocation?.macro && overview.currentLocation?.micro
                                ? `${overview.currentLocation.macro} — ${overview.currentLocation.micro}`
                                : '—'}
                        </span>
                    </div>
                </div>

                <CampaignSigil />
            </header>

            <section className="latest-chronicle" aria-labelledby="latest-chronicle-title">
                <div>
                    {/* No label over the heading: what this card is belongs in the
                        line under it, beside the date it is about. */}
                    <h2 id="latest-chronicle-title">
                        {overview.lastSession?.title ?? t.overview.noSession}
                    </h2>
                    {overview.lastSession ? (
                        <p className="subtitle">
                            {t.overview.lastSession}
                            {' · '}
                            {sessionDate(overview.lastSession.start_time).toLocaleDateString(locale)}
                            {overview.lastSession.session_number ? ` · #${overview.lastSession.session_number}` : ''}
                        </p>
                    ) : (
                        /* An empty state that only says «nothing here» leaves the
                           table waiting for something it has to start itself.
                           The same sentence the setup ends on, where it belongs
                           the second time: this is the page you look at when you
                           wonder where the chronicle is. */
                        <p className="subtitle">
                            {/* The sentence marks its two commands with backticks,
                                which are for a reader who is looking at code, not
                                at a sentence: they become the code they mark. */}
                            {t.setup.doneHow.split('`').map((part, index) => (
                                index % 2 === 1 ? <code key={part}>{part}</code> : part
                            ))}
                        </p>
                    )}
                </div>
                {overview.lastSession && (
                    <Link className="arcane-button" to={`${base}/sessions/${overview.lastSession.session_id}`}>
                        {t.overview.openSession}
                        <Icon name="arrowRight" />
                    </Link>
                )}
            </section>

            <div className="section-head">
                <h2>{t.overview.party}</h2>
                {overview.party.length > 0 && <Link to={`${base}/party`}>{t.nav.seeAll}</Link>}
            </div>
            {overview.party.length === 0 ? (
                <div className="overview-empty">
                    <p>{t.overview.partyEmpty}</p>
                    <Link to={`${base}/setup`}>{t.overview.partyEmptyCta}</Link>
                </div>
            ) : <ul className="party-preview">
                {overview.party.map((member) => (
                    <li key={member.userId}>
                        {member.image ? (
                            <EntityThumbnail image={member.image} icon="characters" shape="portrait" zoomable />
                        ) : (
                            <span className="monogram" aria-hidden="true">
                                {member.name.slice(0, 2).toUpperCase()}
                            </span>
                        )}
                        <Link to={`${base}/characters/${member.shortId}`}>{member.name}</Link>
                        {(member.race || member.class) && (
                            <small>{[member.race, member.class].filter(Boolean).join(' · ')}</small>
                        )}
                    </li>
                ))}
            </ul>}

            <div className="count-grid">
                {tiles.map((tile) => (
                    <StatTile key={tile.to} to={tile.to} value={tile.value} label={tile.label} icon={tile.icon} />
                ))}
            </div>
        </div>
    );
}

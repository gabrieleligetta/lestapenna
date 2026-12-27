import { Link, useParams } from 'react-router-dom';
import { useGuildAiSettings } from '../api/aiSettingsHooks';
import { useGuild, useGuildCampaigns } from '../api/hooks';
import { useT } from '../i18n';
import { Empty, ErrorState, Loading } from '../components/StateViews';
import { CampaignJournalCarousel } from '../components/CampaignJournalCarousel';

/**
 * A new campaign is made in the setup, not in a dialog on top of the deck.
 *
 * The setup page is the one place a campaign is configured: it holds the form,
 * and the two steps that come after it — the size of the table and everyone at
 * it having a name — which a dialog can only send you away to. Creating one here
 * used to open a modal, land on the overview of something half-made, and leave
 * the rest to be discovered.
 */
export function CampaignsPage() {
    const { guildId = '' } = useParams();
    const { data: guild } = useGuild(guildId);
    const { data: campaigns, isLoading, isError, error, refetch } = useGuildCampaigns(guildId);
    const settings = useGuildAiSettings(guildId).data;
    const t = useT();

    if (isLoading) return <Loading />;
    if (isError && !campaigns) return <ErrorState error={error} onRetry={() => refetch()} />;

    const createHref = `/guilds/${guildId}/campaigns/new/setup`;

    if (!campaigns || campaigns.length === 0) {
        const serverReady = !!settings?.can_transcribe && settings.can_store && settings.missing_providers.length === 0;
        return (
            <div>
                <h1>
                    {t.campaigns.title} — {guild?.name}
                </h1>
                <Empty message={t.campaigns.empty} />

                {/*
                  * A server with no campaigns has, almost always, no keys and no
                  * transcription engine either: creating a campaign here used to
                  * produce a table that still could not record, and nothing said
                  * so. The guided path is the primary action; creating just the
                  * campaign stays available for whoever already knows. Once the
                  * server is ready the campaign is the only thing left to do.
                  */}
                {!serverReady && (
                    <p>
                        <Link className="arcane-button" to={`/guilds/${guildId}/setup`}>{t.setup.nav}</Link>
                    </p>
                )}

                <p>
                    <Link className={serverReady ? 'arcane-button' : undefined} to={createHref}>{t.campaignAdmin.emptyCta}</Link>
                </p>
            </div>
        );
    }

    return (
        <div>
            <div className="page-heading">
                <h1>
                    {t.campaigns.title} — {guild?.name}
                </h1>
                <Link className="arcane-button" to={createHref}>
                    {t.campaignAdmin.createCta}
                </Link>
            </div>
            <CampaignJournalCarousel
                campaigns={campaigns}
                guildId={guildId}
                deck={guild?.deck}
                labels={{
                    carousel: t.campaigns.title,
                    previous: t.common.prev,
                    next: t.common.next,
                    active: t.campaigns.active,
                    year: t.overview.year,
                    location: t.overview.location,
                    arcanumName: (arcanum) => t.tarot.arcana[arcanum],
                    coverAlt: (name) => t.tarot.coverAlt(name),
                    needsSetup: t.campaigns.needsSetup,
                }}
            />
        </div>
    );
}

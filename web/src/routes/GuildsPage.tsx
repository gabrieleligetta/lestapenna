import { Navigate } from 'react-router-dom';
import { useGuilds } from '../api/hooks';
import { useT } from '../i18n';
import { GuildDeckShelf } from '../components/GuildDeckShelf';
import { Empty, ErrorState, Loading } from '../components/StateViews';

/**
 * The servers this person plays on.
 *
 * With exactly one, and that one unconfigured, this page has nothing to choose
 * between and one thing to do — so it does it. That is the «the wizard starts at
 * login» case: a new table logs in, lands here, and is already in the setup
 * rather than looking at a single card it cannot open.
 *
 * With several, it does not choose for anybody: the ones still to configure
 * carry a mark on their own deck, and the person picks.
 */
export function GuildsPage() {
    const { data: guilds, isLoading, isError, error } = useGuilds();
    const t = useT();

    if (isLoading) return <Loading />;
    if (isError && !guilds) return <ErrorState error={error} />;
    if (!guilds || guilds.length === 0) return <Empty message={t.guilds.empty} />;

    if (guilds.length === 1 && guilds[0].needsSetup
        && (!guilds[0].resourceState || guilds[0].resourceState === 'healthy')) {
        return <Navigate to={`/guilds/${guilds[0].id}/setup`} replace />;
    }

    return (
        <div>
            <h1>{t.guilds.title}</h1>
            <p className="subtitle">{t.guilds.subtitle}</p>

            <GuildDeckShelf
                guilds={guilds}
                labels={{
                    shelf: t.guilds.title,
                    previous: t.common.prev,
                    next: t.common.next,
                    manage: t.guilds.manage,
                    needsSetup: t.guilds.needsSetup,
                    campaigns: (count) => t.guilds.deckCampaigns(count),
                }}
            />
        </div>
    );
}

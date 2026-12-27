import { Navigate, Outlet, useMatch } from 'react-router-dom';
import { useGuilds } from '../api/hooks';

/**
 * A server's pages stay shut until it is set up.
 *
 * Two things have to be true before this software does anything for a table,
 * and neither of them runs on our account: an AI provider key, and storage of
 * its own. Letting somebody browse a server that cannot record is not
 * generosity — it is a shelf of empty decks and a bot that refuses, with
 * nothing saying why. So the whole server routes to the guided setup until both
 * halves are done.
 *
 * **Two things stay reachable.** The setup itself, obviously. And the privacy
 * page: asking for a copy of your data, or its erasure, is a right and cannot
 * be made conditional on somebody else finishing a form. The server list stays
 * open too, so a person who administers two tables is not trapped in the one
 * that is unconfigured.
 *
 * It gates the web app, not the bot. The bot refuses on its own, in
 * `checkAiReadiness`, from the same answer — so the two cannot disagree about
 * what is missing.
 */
export function SetupGate() {
    const match = useMatch('/guilds/:guildId/*');
    const guildId = match?.params.guildId;
    const guilds = useGuilds();

    // Pending, or a server we do not know: let it through. A network error must
    // not lock somebody out of a table that is perfectly well configured.
    if (!guildId || !guilds.data) return <Outlet />;

    const guild = guilds.data.find((entry) => entry.id === guildId);
    if (!guild?.needsSetup || (guild.resourceState && guild.resourceState !== 'healthy')) return <Outlet />;

    return <Navigate to={`/guilds/${guildId}/setup`} replace />;
}

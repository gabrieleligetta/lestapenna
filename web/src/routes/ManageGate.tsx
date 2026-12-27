import { Navigate, Outlet, useMatch } from 'react-router-dom';
import { useGuilds } from '../api/hooks';

/**
 * The pages that belong to whoever administers the Discord server.
 *
 * The menu has always hidden them from everybody else — the server's settings
 * and the page of the table's own computer — but hiding a link is not a gate:
 * the address still worked, typed or followed from an old tab, and the page
 * came up and then asked the API for things the API would refuse. What a person
 * saw was a page they had been told they could not have, half filled in.
 *
 * **Not every guild page is here.** The AI settings and the guided setup stay
 * open to any member on purpose: they are read-only for somebody who cannot
 * manage, and a table has to be able to see which models it is being recorded
 * with without being an administrator of the chat server it happens to use. The
 * privacy page stays open for a stronger reason — asking for a copy of your own
 * data, or its erasure, is a right and cannot be made conditional on a Discord
 * permission.
 *
 * It gates the site, not the API: `GuildAccessGuard` resolves the same
 * `canManage` on every request, and each endpoint that needs it refuses on its
 * own. This is so a person is not shown a door that opens onto a refusal.
 */
export function ManageGate() {
    const match = useMatch('/guilds/:guildId/*');
    const guildId = match?.params.guildId;
    const guilds = useGuilds();

    // Pending, or a server we do not know: let it through. A network error must
    // not lock an administrator out of their own settings — and everything
    // behind here refuses on the server anyway.
    if (!guildId || !guilds.data) return <Outlet />;

    const guild = guilds.data.find((entry) => entry.id === guildId);
    if (!guild || guild.canManage) return <Outlet />;

    // Where they were going instead: the table itself.
    return <Navigate to={`/guilds/${guildId}/campaigns`} replace />;
}

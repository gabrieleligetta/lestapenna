import { Link, useParams } from 'react-router-dom';
import { useT } from '../i18n';
import { Icon } from './icons';

/**
 * A reference to the session an event came from.
 *
 * The id is a UUID and says nothing to a reader — the number is what the diary,
 * the Discord recap and the table itself call that evening, so that is what is
 * shown, and it goes to the session rather than sitting there as text. A
 * session with no number yet still links; it just has nothing to be called.
 *
 * The route comes from the URL rather than a prop: every caller of this already
 * lives under /guilds/:guildId/campaigns/:campaignId.
 */
export function SessionLink({
    sessionId,
    sessionNumber,
    icon = false,
}: {
    sessionId: string | null | undefined;
    sessionNumber?: number | null;
    icon?: boolean;
}) {
    const t = useT();
    const { guildId, campaignId } = useParams();
    if (!sessionId) return null;

    const label = sessionNumber == null
        ? t.fields.session
        : `${t.fields.session} ${sessionNumber}`;

    if (!guildId || !campaignId) return <span>{label}</span>;

    return (
        <Link className="session-link" to={`/guilds/${guildId}/campaigns/${campaignId}/sessions/${sessionId}`}>
            {icon && <Icon name="sessions" />}
            {label}
        </Link>
    );
}

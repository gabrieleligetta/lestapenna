import { Link, NavLink, useLocation } from 'react-router-dom';
import { useScopeParams } from '../hooks/useScopeParams';
import { useCampaignOverview, useCampaignPermissions, useGuild, useGuilds, useResourceStatus } from '../api/hooks';
import { useT } from '../i18n';
import type { EntityType } from '../api/types';
import { useDialogBehaviour } from './useDialogBehaviour';
import { ScopeSeal } from './ScopeSeal';
import { Icon, type IconName } from './icons';

type EntityNavItem = EntityType & IconName;

// Grouped by what a player comes looking for. Overview, the sessions and the
// Bard lead without a heading: they are the reason to open the app. Everything
// else is the story, the people in it, or the world it happens in — and the
// campaign's own settings sit apart at the bottom, since they are not the story.
const CHRONICLE_NAV: EntityNavItem[] = ['quests', 'timeline'];
const COMPANY_NAV: EntityNavItem[] = ['npcs', 'factions'];
const WORLD_NAV: EntityNavItem[] = ['locations', 'bestiary', 'inventory', 'artifacts'];

interface Props {
    /** Drawer state; ignored above the `lg` breakpoint, where the sidebar is a column. */
    open: boolean;
    isDesktop: boolean;
    onClose: () => void;
    onDismiss: () => void;
}

export function Sidebar({ open, isDesktop, onClose, onDismiss }: Props) {
    const { guildId = '', campaignId = '' } = useScopeParams();
    const t = useT();
    // Below `lg` the sidebar is a dialog, and gets the dialog contract: Escape
    // closes, Tab stays inside, focus goes back to the toggle. Above it, it is a
    // column of the page and none of that applies.
    const navRef = useDialogBehaviour<HTMLElement>(!isDesktop && open, onDismiss);

    // Same query key as CampaignLayout, so this is a cache read and not a second
    // request — the counts come along for free.
    const { data: overview } = useCampaignOverview(campaignId);
    // Same query as the overview: the Settings entry only appears to those who
    // can actually use it, instead of leading to a page of nothing but 403s.
    const { canManageMembers } = useCampaignPermissions(campaignId);
    // Same query key as the pages that already ask for it, so this is a cache
    // read: it decides which of the server's own entries are worth showing.
    const { data: guild } = useGuild(guildId);
    /**
     * Whether this server still owes the setup.
     *
     * Read from the same list `SetupGate` decides on — a cache hit, since that
     * gate asks for it on every route of a server — so the menu and the router
     * cannot disagree about whether a server is open.
     */
    const guilds = useGuilds();
    const needsSetup = guilds.data?.find((entry) => entry.id === guildId)?.needsSetup ?? false;

    /**
     * The pages an open incident is repaired on.
     *
     * Taken from the incident's own `repair_url` rather than from a map of
     * resource names kept here: the server already answers where the fix is, and
     * a second table would go stale the first time a resource is added. The
     * banner says what is broken; this says where, on the menu entry that opens
     * it — because a banner scrolls past and a menu does not.
     */
    const resource = useResourceStatus(guildId);
    const repairPaths = (resource.data?.incidents ?? []).map((incident) => incident.repair_url.split('?')[0]);
    const alerted = (to: string) => repairPaths.some((path) => path === to);

    const collapsed = !isDesktop && !open;

    const base = `/guilds/${guildId}/campaigns/${campaignId}`;

    /** Counts the overview already carries; the rest render without a number rather than guessing. */
    const counts: Partial<Record<EntityType, number>> = overview
        ? {
              characters: overview.party.length,
              npcs: overview.counts.npcs,
              locations: overview.counts.locations,
              factions: overview.counts.factions,
              quests: overview.counts.openQuests,
              inventory: overview.counts.inventory,
              artifacts: overview.counts.artifacts,
              bestiary: overview.counts.bestiary,
              sessions: overview.counts.sessions,
          }
        : {};

    const { pathname } = useLocation();
    const partyCurrent = pathname === `${base}/party` || pathname.startsWith(`${base}/characters`);

    /** A cross in danger red, and the state in words for anyone who cannot see it. */
    const incidentMark = (
        <span className="sidebar-alert">
            <Icon name="failed" />
            <span className="visually-hidden">{t.resourceProtection.degradedTitle}</span>
        </span>
    );

    const entityLink = (entityType: EntityNavItem) => (
        <li key={entityType}>
            <NavLink to={`${base}/${entityType}`} className="sidebar-link" onClick={onClose}>
                <Icon name={entityType} />
                <span className="sidebar-label">{t.entities[entityType]}</span>
                {counts[entityType] !== undefined && <span className="sidebar-count">{counts[entityType]}</span>}
            </NavLink>
        </li>
    );

    return (
        <aside
            ref={navRef}
            id="app-sidebar"
            className={`app-sidebar${open ? ' is-open' : ''}`}
            // As a column the inner <nav> is the landmark; a named complementary
            // around it announced the same "Campaign" region twice.
            role={isDesktop ? 'none' : 'dialog'}
            aria-modal={!isDesktop && open ? true : undefined}
            aria-label={isDesktop ? undefined : campaignId ? t.nav.sections.campaign : t.nav.sections.server}
            // Keeps the closed drawer out of the tab order and off screen readers.
            // Without it the links are merely translated off-screen and still focusable.
            inert={collapsed}
        >
            {!isDesktop && (
                <button
                    type="button"
                    className="icon-button sidebar-close"
                    data-drawer-close
                    aria-label={t.nav.close}
                    onClick={onDismiss}
                >
                    <Icon name="close" />
                </button>
            )}
            <nav aria-label={campaignId ? t.nav.sections.campaign : t.nav.sections.server}>
            {guildId ? (
                /* Which table, which campaign — and the way to any other. */
                <ScopeSeal onNavigate={onClose} />
            ) : (
                <ul className="sidebar-list">
                    <li>
                        <NavLink to="/guilds" end className="sidebar-link" onClick={onClose}>
                            <Icon name="servers" />
                            <span className="sidebar-label">{t.nav.servers}</span>
                        </NavLink>
                    </li>
                </ul>
            )}

            {guildId && !campaignId && (
                <>
                    {/* The server's own affairs. They used to be two links piled
                        under the title of the campaigns page, which is a page
                        about campaigns; they belong here, where the server is.
                        Hidden once inside a campaign: showing both together
                        reads as "which of these am I even configuring". */}
                    {/* One way in, while the server is still shut.
                        `SetupGate` routes every other page of an unconfigured
                        server back to the setup, so a menu of five entries was
                        five ways of arriving at the same page — and it read as
                        an app that ignores its own navigation. */}
                    <ul className="sidebar-list sidebar-list--lead">
                        {!needsSetup && (
                            <li>
                                <NavLink to={`/guilds/${guildId}/campaigns`} end className="sidebar-link" onClick={onClose}>
                                    <Icon name="servers" />
                                    <span className="sidebar-label">{t.campaigns.title}</span>
                                </NavLink>
                            </li>
                        )}
                        {needsSetup ? (
                            <li>
                                <NavLink to={`/guilds/${guildId}/setup`} className="sidebar-link" onClick={onClose}>
                                    <Icon name="check" />
                                    <span className="sidebar-label">{t.setup.nav}</span>
                                </NavLink>
                            </li>
                        ) : (<>
                        {/* Still reachable once the server opens.
                            `needsSetup` answers «could this table record at all»,
                            and it goes false the moment a key and a bucket exist —
                            while the setup page still has steps on it: the
                            channels, the campaign's world, the characters, the
                            cleanup policy. Dropping the entry at that exact
                            moment left the page with no way back to it. */}
                        {/* Managers only: for anyone else the wizard is read-only,
                            and «Set up this server» promised them a job they
                            could not do. */}
                        {guild?.canManage && (
                            <li>
                                <NavLink to={`/guilds/${guildId}/setup`} className="sidebar-link" onClick={onClose}>
                                    <Icon name="check" />
                                    <span className="sidebar-label">{t.setup.nav}</span>
                                </NavLink>
                            </li>
                        )}
                        {guild?.canManage && (
                            <li>
                                <NavLink
                                    to={`/guilds/${guildId}/settings`}
                                    className="sidebar-link"
                                    onClick={onClose}
                                >
                                    <Icon name="settings" />
                                    <span className="sidebar-label">{t.guildSettings.nav}</span>
                                </NavLink>
                            </li>
                        )}
                        <li>
                            <NavLink to={`/guilds/${guildId}/ai`} className="sidebar-link" onClick={onClose}>
                                <Icon name="sealed" />
                                <span className="sidebar-label">{t.aiSettings.nav}</span>
                                {alerted(`/guilds/${guildId}/ai`) && incidentMark}
                            </NavLink>
                        </li>
                        {guild?.canManage && (
                            <li>
                                <NavLink to={`/guilds/${guildId}/remote`} className="sidebar-link" onClick={onClose}>
                                    <Icon name="screen" />
                                    <span className="sidebar-label">{t.remoteServer.nav}</span>
                                    {alerted(`/guilds/${guildId}/remote`) && incidentMark}
                                </NavLink>
                            </li>
                        )}
                        <li>
                            <NavLink to={`/guilds/${guildId}/privacy`} className="sidebar-link" onClick={onClose}>
                                <Icon name="owner" />
                                <span className="sidebar-label">{t.privacy.nav}</span>
                            </NavLink>
                        </li>
                        </>)}
                    </ul>
                </>
            )}

            {campaignId ? (
                <>
                    <ul className="sidebar-list sidebar-list--lead">
                        <li>
                            <NavLink to={base} end className="sidebar-link" onClick={onClose}>
                                <Icon name="overview" />
                                <span className="sidebar-label">{t.nav.overview}</span>
                            </NavLink>
                        </li>
                        {entityLink('sessions')}
                        <li>
                            <NavLink to={`${base}/bard`} className="sidebar-link" onClick={onClose}>
                                <Icon name="sparkles" />
                                <span className="sidebar-label">{t.bard.navLabel}</span>
                            </NavLink>
                        </li>
                    </ul>

                    <p className="sidebar-heading">{t.nav.sections.chronicle}</p>
                    <ul className="sidebar-list">
                        {CHRONICLE_NAV.map(entityLink)}
                        {/* The campaign's own pictures: the ones that are of a
                            moment rather than of a subject. A look is not here —
                            it belongs to the sheet it is a look of. */}
                        <li>
                            <NavLink to={`${base}/scenes`} className="sidebar-link" onClick={onClose}>
                                <Icon name="image" />
                                <span className="sidebar-label">{t.scenes.nav}</span>
                            </NavLink>
                        </li>
                    </ul>

                    <p className="sidebar-heading">{t.nav.sections.company}</p>
                    <ul className="sidebar-list">
                        {/* One entry for the party and the characters list: two
                            links to the same people read as two different sets.
                            The list stays one click away, from the party page. */}
                        <li>
                            <Link
                                to={`${base}/party`}
                                className={`sidebar-link${partyCurrent ? ' active' : ''}`}
                                aria-current={partyCurrent ? 'page' : undefined}
                                onClick={onClose}
                            >
                                <Icon name="characters" />
                                <span className="sidebar-label">{t.overview.party}</span>
                                {counts.characters !== undefined && (
                                    <span className="sidebar-count">{counts.characters}</span>
                                )}
                            </Link>
                        </li>
                        {COMPANY_NAV.map(entityLink)}
                    </ul>

                    <p className="sidebar-heading">{t.nav.sections.world}</p>
                    <ul className="sidebar-list">{WORLD_NAV.map(entityLink)}</ul>

                    {canManageMembers && (
                        <div className="sidebar-manage">
                            <p className="sidebar-heading">{t.nav.sections.manage}</p>
                            <ul className="sidebar-list">
                                <li>
                                    <NavLink to={`${base}/settings`} className="sidebar-link" onClick={onClose}>
                                        <Icon name="edit" />
                                        <span className="sidebar-label">{t.campaignAdmin.settingsNav}</span>
                                    </NavLink>
                                </li>
                                <li>
                                    <NavLink to={`${base}/ai`} className="sidebar-link" onClick={onClose}>
                                        <Icon name="memory" />
                                        <span className="sidebar-label">{t.aiSettings.campaignNav}</span>
                                    </NavLink>
                                </li>
                            </ul>
                        </div>
                    )}
                </>
            ) : null}

            </nav>
        </aside>
    );
}

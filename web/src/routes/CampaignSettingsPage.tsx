import { ReferenceImagesPanel } from '../components/ReferenceImagesPanel';
import { CampaignCardPanel } from '../components/CampaignCardPanel';
import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import {
    useCampaignAdminActions,
    useCampaignMembers,
    useCampaignPermissions,
    useCampaignSettings,
    useGuild,
    useGuildCampaigns,
} from '../api/hooks';
import type { CampaignMember } from '../api/types';
import { useT } from '../i18n';
import { Badge } from '../components/Badge';
import { ConfirmModal } from '../components/ConfirmModal';
import { InvitePlayerModal } from '../components/InvitePlayerModal';
import { Empty, ErrorState, Loading } from '../components/StateViews';
import { FormFeedback } from '../components/FormFeedback';
import { TabPanel, Tabs } from '../components/Tabs';
import { ReadOnlyNotice } from '../components/ReadOnlyNotice';


/**
 * The table's configuration: the web counterpart of `$setworld`, `$language` and
 * `$membri`.
 *
 * Reserved for masters: this is not where game data is corrected, it is where
 * you decide who sits at the table and which world is played in.
 */
/** The order of the tabs: the table, who sits at it, its card, its pictures. */
const TAB_IDS = ['campaign', 'members', 'card', 'images'];

export function CampaignSettingsPage() {
    const { guildId = '', campaignId = '' } = useParams();
    const t = useT();
    /**
     * Which tab is open, kept in the URL — so a link can point at the members
     * rather than at the top, and coming back from a modal does not throw the
     * reader to the first tab. An unknown value falls back to the first.
     */
    const [params, setParams] = useSearchParams();
    const requested = params.get('tab') ?? '';
    const tab = TAB_IDS.includes(requested) ? requested : 'campaign';
    const openTab = (id: string) => setParams(id === 'campaign' ? {} : { tab: id }, { replace: true });
    const { canManageMembers, isLoading: permissionsLoading } = useCampaignPermissions(campaignId);
    const settings = useCampaignSettings(campaignId);
    const members = useCampaignMembers(campaignId);
    const actions = useCampaignAdminActions(campaignId);
    // Which campaign IS being recorded, when it is not this one. «Another
    // campaign» on its own left the reader to go and find out which, and the
    // deck already carries `isActive`, so no endpoint is needed to say it.
    // A server with campaigns and none active is a real state — creating one
    // does not activate it — so the third answer is not «another one».
    const campaigns = useGuildCampaigns(guildId);
    const activeElsewhere = campaigns.data?.find(c => c.isActive && String(c.id) !== campaignId);
    // A cache read on every page that has already asked: the card is previewed
    // in the deck of the server it belongs to.
    const { data: guild } = useGuild(guildId);

    const [autoUpdate, setAutoUpdate] = useState(false);
    const [artDirection, setArtDirection] = useState('');
    const [saved, setSaved] = useState(false);
    const [pendingRemoval, setPendingRemoval] = useState<CampaignMember | null>(null);
    const [inviting, setInviting] = useState(false);

    useEffect(() => {
        if (!settings.data) return;
        setAutoUpdate(settings.data.allow_auto_character_update);
        setArtDirection(settings.data.art_direction ?? '');
    }, [settings.data]);

    if (settings.isLoading || permissionsLoading) return <Loading />;
    if (settings.isError && !settings.data) {
        return <ErrorState error={settings.error} onRetry={() => settings.refetch()} />;
    }

    const readOnly = !canManageMembers;
    const dirty = autoUpdate !== settings.data?.allow_auto_character_update
        || artDirection.trim() !== (settings.data?.art_direction ?? '');

    /** What is left here: the two settings that are this page's own. */
    async function save(event: React.FormEvent) {
        event.preventDefault();
        setSaved(false);
        const result = await actions.updateSettings({
            allow_auto_character_update: autoUpdate,
            art_direction: artDirection.trim() || null,
        });
        if (result) setSaved(true);
    }

    return (
        <div className="settings-page">
            <h1>{t.campaignAdmin.settingsTitle}</h1>
            {readOnly && <ReadOnlyNotice message={t.campaignAdmin.masterOnly} />}

            {/* Four things that have nothing to do with each other: the table,
                who sits at it, the card it is dealt as, and the pictures the AI
                draws from. One under the other they were a page to scroll
                looking for the one you came for. */}
            <Tabs
                tabs={TAB_IDS.map((id) => ({
                    id,
                    label: t.campaignAdmin.tabs[id as keyof typeof t.campaignAdmin.tabs],
                }))}
                current={tab}
                label={t.campaignAdmin.settingsTitle}
                onChange={openTab}
            />

            {tab === 'campaign' && <TabPanel id="campaign">
            {/* Not inside the form and not behind `readOnly`: choosing what the
                table is about to play is the same gesture as `/selectcampaign`
                in chat, which any member may make. Until this existed it was
                the one thing the web could read and not write. */}
            <section className="settings-section">
                <h2>{t.campaignAdmin.activeTitle}</h2>
                <p className="settings-hint">{t.campaignAdmin.activateHint}</p>
                {/* A line in its own section, not `.status`: that box is the
                    centred dashed panel an empty page is made of, and dropped
                    into a column of left-aligned settings it read as an alert
                    about something that had gone wrong. */}
                <p className="settings-hint" role="status">
                    {settings.data?.is_active
                        ? <><Badge tone="success">{t.campaigns.active}</Badge> {t.campaignAdmin.activeYes}</>
                        : activeElsewhere
                            ? <>
                                {t.campaignAdmin.activeOther}{' '}
                                <Link to={`/guilds/${guildId}/campaigns/${activeElsewhere.id}`}>
                                    {activeElsewhere.name}
                                </Link>
                            </>
                            : t.campaignAdmin.activeNone}
                </p>
                {!settings.data?.is_active && (
                    <button
                        type="button"
                        className="primary"
                        disabled={actions.busy}
                        onClick={() => actions.activate()}
                    >
                        {t.campaignAdmin.activate}
                    </button>
                )}
            </section>

            {/* The world is filled in in one place, and it is not this one.
                The form belongs to the campaign's setup — the page that also
                counts what is still missing and says so — and a second copy of
                it here is how one of the two falls behind, which is exactly what
                happened before: no founding event, no size of the table, and a
                «year zero» that restarts the count instead of showing the origin
                already chosen. */}
            <section className="settings-section">
                <h2>{t.campaignAdmin.worldTitle}</h2>
                <p className="settings-hint">{t.campaignAdmin.worldElsewhere}</p>
                <p>
                    <Link className="arcane-button" to={`/guilds/${guildId}/campaigns/${campaignId}/setup`}>
                        {t.campaignAdmin.worldEdit}
                    </Link>
                </p>
            </section>

            {/* A heading and a section, like every other block on this page:
                without one the checkbox followed a button with nothing saying
                what it belonged to, and the form sat at a different width from
                everything above it. */}
            <section className="settings-section">
                <h2>{t.campaignAdmin.aiHereTitle}</h2>
                <p className="settings-hint">{t.campaignAdmin.aiHereIntro}</p>
                <form className="settings-form" onSubmit={save}>

                <label className="settings-form__check">
                    <input
                        type="checkbox"
                        checked={autoUpdate}
                        disabled={readOnly || actions.busy}
                        onChange={(event) => {
                            setAutoUpdate(event.target.checked);
                            setSaved(false);
                        }}
                    />
                    <span>
                        {t.campaignAdmin.autoCharacterUpdate}
                        <small>{t.campaignAdmin.autoCharacterUpdateHint}</small>
                    </span>
                </label>

                <label>
                    <span>{t.references.artDirection}</span>
                    <textarea
                        value={artDirection}
                        rows={2}
                        maxLength={400}
                        disabled={readOnly || actions.busy}
                        placeholder={t.references.artDirectionPlaceholder}
                        onChange={(event) => {
                            setArtDirection(event.target.value);
                            setSaved(false);
                        }}
                    />
                    <small>{t.references.artDirectionHint}</small>
                </label>

                <FormFeedback
                    error={actions.error}
                    errorLabel={t.common.error}
                    saved={saved}
                    savedLabel={t.campaignAdmin.saved}
                />

                <div className="modal-actions">
                    <button type="submit" className="primary" disabled={readOnly || actions.busy || !dirty}>
                        {t.campaignAdmin.save}
                    </button>
                </div>
                </form>
            </section>

            {/* Where the rest of this campaign is configured. A naked link at
                the bottom of the page read as a leftover; the server's own
                settings say «elsewhere» the same way. */}
            <section className="settings-section">
                <h2>{t.guildSettings.elsewhereTitle}</h2>
                <p>
                    <Link to={`/guilds/${guildId}/campaigns/${campaignId}/ai`}>{t.aiSettings.campaignLink}</Link>
                </p>
            </section>
            </TabPanel>}

            {tab === 'members' && <TabPanel id="members">
            <section>
                <h2>{t.campaignAdmin.membersTitle}</h2>
                <p className="settings-hint">{t.campaignAdmin.membersIntro}</p>
                {/* Somebody can only seat themselves — filling in a sheet is the
                    gesture — so the one thing a master can do about a player who
                    is not here yet is tell them where to go. */}
                {!readOnly && (
                    <div className="my-character__role">
                        <button type="button" onClick={() => setInviting(true)}>
                            {t.invite.button}
                        </button>
                        <InvitePlayerModal
                            campaignId={campaignId}
                            open={inviting}
                            onClose={() => setInviting(false)}
                        />
                    </div>
                )}
                {members.isLoading ? (
                    <Loading />
                ) : members.isError && !members.data ? (
                    <ErrorState error={members.error} onRetry={() => members.refetch()} />
                ) : (members.data ?? []).length === 0 ? (
                    <Empty message={t.campaignAdmin.membersEmpty} />
                ) : (
                    <ul className="members-list">
                        {(members.data ?? []).map((member) => (
                            <li key={member.user_id} className="members-list__row">
                                <span className="members-list__who">
                                    <strong>
                                        {member.display_name
                                            ?? member.character_name
                                            ?? t.campaignAdmin.unknownMember}
                                    </strong>
                                    <small>
                                        {[
                                            member.character_name ?? t.campaignAdmin.noCharacter,
                                            member.username ? `@${member.username}` : member.user_id,
                                        ].join(' · ')}
                                    </small>
                                </span>
                                <span className="members-list__role">
                                    {member.enrolled
                                        ? (member.role === 'MASTER'
                                            ? t.campaignAdmin.roleMaster
                                            : t.campaignAdmin.rolePlayer)
                                        : (
                                            <em title={t.campaignAdmin.notEnrolledHint}>
                                                {t.campaignAdmin.notEnrolled}
                                            </em>
                                        )}
                                </span>
                                {!readOnly && (
                                    <span className="members-list__actions">
                                        {member.enrolled ? (
                                            member.role === 'PLAYER' ? (
                                                <button
                                                    type="button"
                                                    className="danger-button"
                                                    disabled={actions.busy}
                                                    onClick={() => setPendingRemoval(member)}
                                                >
                                                    {t.campaignAdmin.removeMember}
                                                </button>
                                            ) : null
                                        ) : (
                                            <button
                                                type="button"
                                                disabled={actions.busy}
                                                onClick={() => actions.setMemberRole(member.user_id, 'PLAYER')}
                                            >
                                                {t.campaignAdmin.enroll}
                                            </button>
                                        )}
                                    </span>
                                )}
                            </li>
                        ))}
                    </ul>
                )}
            </section>

            </TabPanel>}

            {tab === 'card' && <TabPanel id="card">
            {settings.data && (
                <CampaignCardPanel
                    campaignId={campaignId}
                    campaignName={settings.data.name}
                    arcanum={settings.data.tarot_arcana}
                    cardGround={settings.data.card_ground}
                    // The metal and the symbol are the server's, so the card is
                    // previewed in the deck it will actually be dealt from.
                    guildId={guildId}
                    deck={guild?.deck}
                    coverUrl={settings.data.cover_url}
                    readOnly={readOnly}
                    busy={actions.busy}
                    onChooseArcanum={(arcanum) => actions.updateSettings({ tarot_arcana: arcanum })}
                    onChooseGround={(card_ground) => actions.updateSettings({ card_ground })}
                />
            )}

            </TabPanel>}

            {tab === 'images' && <TabPanel id="images">
                <ReferenceImagesPanel campaignId={campaignId} scope="campaign" canEdit={!readOnly} />
            </TabPanel>}

            <ConfirmModal
                open={pendingRemoval !== null}
                title={t.campaignAdmin.removeMember}
                question={pendingRemoval
                    ? t.campaignAdmin.removeMemberConfirm(
                        pendingRemoval.display_name
                        ?? pendingRemoval.character_name
                        ?? pendingRemoval.user_id,
                    )
                    : ''}
                busy={actions.busy}
                error={actions.error}
                confirmLabel={t.campaignAdmin.removeMember}
                busyLabel={t.common.loading}
                onClose={() => setPendingRemoval(null)}
                onConfirm={async () => {
                    if (!pendingRemoval) return;
                    const result = await actions.removeMember(pendingRemoval.user_id);
                    if (result !== null) setPendingRemoval(null);
                }}
            />
        </div>
    );
}

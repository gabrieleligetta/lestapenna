import { useState } from 'react';
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom';
import {
    useCampaignEmbedding,
    useGuild,
    useGuildCampaigns,
    useCampaignMembers,
    useMembershipActions,
    useParty,
    useVoiceTable,
} from '../api/hooks';
import type { CampaignSummary } from '../api/types';
import { useT } from '../i18n';
import { Modal } from '../components/Modal';
import { ErrorState, Loading } from '../components/StateViews';
import { CampaignForm } from '../components/CampaignForm';
import { MyCharacterPanel } from '../components/MyCharacterPanel';
import { InvitePlayerModal } from '../components/InvitePlayerModal';
import { Icon } from '../components/icons';
import { ReadOnlyNotice } from '../components/ReadOnlyNotice';
import { CampaignEmbedding } from './CampaignEmbedding';
import { SetupStep } from './GuildSetupWizard';

/** The id that means «none yet»: this page is then the one that makes it. */
export const NEW_CAMPAIGN = 'new';

/**
 * The two steps that belong to a campaign, and to no other campaign.
 *
 * Split out of the server's setup, which held all four. Half of that page was
 * the server's — channels, a key, a bucket — and half was ONE campaign's, so it
 * had to work out which campaign it was talking about: it took the one in the
 * query string, else the one being played, else whichever came back first, and
 * said so nowhere. Everything that went wrong with it went wrong there: a
 * «table is ready» dialog about a campaign the reader had not opened, a key
 * step reported as owed because a *campaign* had no memory model.
 *
 * Here the campaign is in the path, so there is nothing to work out. The
 * numbering keeps going from the server's page — three and four, the same four
 * the bot lists when it joins — because it is one setup seen in two places, not
 * two setups.
 */
export function CampaignSetupPage() {
    const { guildId = '', campaignId = '' } = useParams();
    const navigate = useNavigate();
    const t = useT();

    const guild = useGuild(guildId);
    const campaigns = useGuildCampaigns(guildId);

    const making = campaignId === NEW_CAMPAIGN;
    const campaign = making
        ? undefined
        : campaigns.data?.find((entry) => String(entry.id) === campaignId);

    // Enabled by the empty id while the campaign is being made: a hook has to
    // run on every render, campaign or no campaign.
    const party = useParty(campaign ? String(campaign.id) : '');
    const embedding = useCampaignEmbedding(campaign ? String(campaign.id) : '');

    /**
     * Who may change what, on a page everybody at the table has a reason to open.
     *
     * Step four is a player's own sheet — the name without which the Bard skips
     * their voice — so this page is not an administrator's page. Step three is
     * the world, and that is a master's or a server administrator's: the same
     * answer the menu uses to decide whether to show this campaign's settings,
     * and the same one `CampaignMasterGuard` enforces behind it. It comes on the
     * campaign itself, so no second request asks what the deck already knows.
     *
     * Making a campaign is the exception: there is no campaign to be master of
     * yet, so it takes the server's own `canManage`, which is what the endpoint
     * demands too.
     */
    const mayConfigure = making
        ? guild.data?.canManage === true
        : campaign?.canConfigure === true;

    if (campaigns.isLoading) return <Loading />;
    if (campaigns.isError && !campaigns.data) {
        return <ErrorState error={campaigns.error} onRetry={() => campaigns.refetch()} />;
    }
    // A campaign that is not on this server: not an error page, a wrong link.
    if (!making && campaigns.data && campaign === undefined) {
        return <ErrorState error={new Error(t.campaigns.empty)} />;
    }
    // Only the creation is a gate, and only while the answer is known: bouncing
    // somebody because a request is still in flight would lock out the very
    // administrator the page is for.
    if (making && guild.isLoading) return <Loading />;
    if (making && !mayConfigure) return <Navigate to={`/guilds/${guildId}/campaigns`} replace />;

    return (
        <CampaignSetupSteps
            guildId={guildId}
            guildName={guild.data?.name}
            campaign={campaign}
            mayConfigure={mayConfigure}
            mayNominateDm={guild.data?.canManage === true}
            charactersPresent={(party.data?.members.length ?? 0) + (campaign?.narrators ?? 0)}
            masters={campaign?.narrators ?? 0}
            // A model written by an old automatic pipeline is useful history,
            // but it is not the explicit production configuration this setup
            // now requires. The section below shows and preselects that model.
            memoryChosen={embedding.data?.confirmed === true}
            onCreated={(id) => navigate(`/guilds/${guildId}/campaigns/${id}/setup`, { replace: true })}
        />
    );
}

function CampaignSetupSteps({
    guildId, guildName, campaign, mayConfigure, mayNominateDm, charactersPresent, masters, memoryChosen, onCreated,
}: {
    guildId: string;
    guildName: string | undefined;
    /** Undefined while the campaign is being made: the form below is what makes it. */
    campaign: CampaignSummary | undefined;
    /** Whether the reader may change the world. Their own sheet is theirs regardless. */
    mayConfigure: boolean;
    mayNominateDm: boolean;
    charactersPresent: number;
    /** How many sheets say «I run this table». One, and only one, is the answer. */
    masters: number;
    /** Whether this campaign's memory has a model, asked of the campaign itself. */
    memoryChosen: boolean;
    onCreated: (campaignId: number) => void;
}) {
    const t = useT();
    const navigate = useNavigate();
    const [inviting, setInviting] = useState(false);

    /**
     * `worldConfigured` is the server's answer, from the same function `$listen`
     * asks before recording: the year, somewhere the party is, and a party name
     * of the table's own. The size of the table is asked here too, and it counts
     * whoever runs it — so «1» is a table of one, which is nobody playing.
     */
    const worldDone = !!campaign?.worldConfigured && (campaign.expectedPlayers ?? 0) >= 2;
    /**
     * The memory model is the campaign's, never the server's.
     *
     * It is fixed at the first indexing — what is written in one language is not
     * found by searching in another — so a campaign that never chooses has it
     * chosen for it by its first session. It used to be asked in the server's
     * key step, where it made that step go red for something that was not the
     * server's at all.
     */
    const memoryDone = campaign !== undefined && memoryChosen;
    const campaignDone = worldDone && memoryDone;

    /**
     * Everyone expected, not merely somebody.
     *
     * The roster says who has turned up; the campaign says how many are meant to.
     * Without the second number the step could only report presence, never
     * absence — and absence is the thing that costs a table a transcript.
     */
    const charactersExpected = campaign?.expectedPlayers ?? null;
    /**
     * One narrator seat, and exactly one. Its transcript name is the fixed
     * “Dungeon Master”; it is not a character sheet.
     */
    const charactersDone = campaign !== undefined
        && charactersPresent >= Math.max(charactersExpected ?? 2, 2)
        && masters === 1;

    /**
     * The moment the last step falls into place.
     *
     * The one thing left is not on this site at all: it is a command in a voice
     * channel, so it is said once, in a dialog nobody can walk past, and the way
     * out of the dialog is the campaign itself. `dismissed` remembers the press,
     * so somebody who closes it to check something is not shown it again.
     */
    const [dismissed, setDismissed] = useState(false);
    const celebrate = campaignDone && charactersDone && !dismissed && campaign !== undefined;

    return (
        <div className="settings-page">
            <Modal open={celebrate} onClose={() => setDismissed(true)} title={t.setup.doneTitle}>
                {/* Modal's `title` prop is aria-only — every other caller with
                    real content (ConfirmModal, AiCostConfirmationModal) draws
                    its own visible heading. This one didn't, so a genuine
                    "you're done" moment opened on a bare paragraph. */}
                <h2>{t.setup.doneTitle}</h2>
                <p>{t.setup.doneIntro}</p>
                <p className="settings-hint">{t.setup.doneHow}</p>
                <div className="ai-credential__row">
                    <button
                        type="button"
                        className="primary"
                        onClick={() => {
                            setDismissed(true);
                            navigate(`/guilds/${guildId}/campaigns/${campaign?.id}`);
                        }}
                    >
                        {t.setup.doneGo}
                    </button>
                </div>
            </Modal>

            <h1>{campaign ? campaign.name : t.setup.campaignPageNew}</h1>
            <p className="settings-intro">{t.setup.campaignPageIntro}</p>
            {/* Where this campaign is, and the way back to it: the server's own
                two steps are a different page now, and somebody who arrived from
                the deck has to be able to go back to it. */}
            <p className="settings-hint">
                <Link to={`/guilds/${guildId}/campaigns`}>{guildName ?? t.campaigns.title}</Link>
            </p>

            <p className={campaignDone && charactersDone ? 'status' : 'form-error'} role="status">
                {campaignDone && charactersDone ? t.setup.campaignPageReady : t.setup.campaignPageBlocked}
            </p>

            <SetupStep
                index={3}
                title={t.setup.campaignTitle}
                what={t.setup.hubStepCampaignWhat}
                done={campaignDone}
            >
                {/* The world is a master's. Somebody merely at the table reads
                    what it says and goes on to step four, which is theirs. */}
                {!mayConfigure && <ReadOnlyNotice message={t.campaignAdmin.masterOnly} />}
                <CampaignStep
                    guildId={guildId}
                    readOnly={!mayConfigure}
                    existing={campaign}
                    needsAction={!worldDone}
                    onCreated={onCreated}
                />

                {/* The campaign's memory, next to the campaign it belongs to.
                    The list the server offers is already filtered by what this
                    table actually has: its own machine when there is an address
                    for it, and the cloud models of the keys it holds. */}
                {campaign && (
                    <>
                        <p className="settings-hint">{t.setup.embeddingScope(campaign.name)}</p>
                        <CampaignEmbedding campaignId={String(campaign.id)} readOnly={!mayConfigure} />
                    </>
                )}
            </SetupStep>

            <SetupStep
                index={4}
                title={t.setup.hubStepCharacters}
                what={charactersExpected === null
                    ? t.setup.hubStepCharactersWhat
                    : t.setup.hubStepCharactersCount(String(charactersPresent), String(charactersExpected))}
                done={charactersDone}
            >
                {campaign && (
                    <>
                        <DmSetupPanel
                            campaignId={String(campaign.id)}
                            mayNominate={mayNominateDm}
                            masters={masters}
                        />
                        {/* The sheet itself, not a link to it. Somebody who has
                            just created the campaign one box up is one field away
                            from being recordable, and sending them to another
                            page to type one name is how a setup gets abandoned
                            two thirds of the way through. */}
                        <MyCharacterPanel
                            campaignId={String(campaign.id)}
                            base={`/guilds/${guildId}/campaigns/${campaign.id}`}
                        />
                        {/* Step four is the one that stalls: everybody has to
                            fill in their own sheet, and until now nothing here
                            said how to reach the people who have not. */}
                        {mayConfigure && (
                            <div className="my-character__role">
                                <button type="button" onClick={() => setInviting(true)}>
                                    {t.invite.button}
                                </button>
                                <InvitePlayerModal
                                    campaignId={String(campaign.id)}
                                    open={inviting}
                                    onClose={() => setInviting(false)}
                                />
                            </div>
                        )}
                        <VoiceRoster campaignId={String(campaign.id)} />
                    </>
                )}
                {/* Not a condition of anything, and said here because this is
                    where the people are: the table has to be able to see, at a
                    glance, that it is being recorded. */}
                <p className="settings-hint">{t.setup.readyNickname}: {t.setup.readyNicknameHint}</p>
            </SetupStep>
        </div>
    );
}

function DmSetupPanel({ campaignId, mayNominate, masters }: {
    campaignId: string;
    mayNominate: boolean;
    masters: number;
}) {
    const t = useT();
    const members = useCampaignMembers(campaignId);
    const actions = useMembershipActions(campaignId);
    const candidates = (members.data ?? []).filter((member) =>
        member.enrolled && member.role === 'PLAYER' && !member.character_name && member.has_characters !== true,
    );

    return (
        <section className="dm-setup">
            <h3>{t.campaignAdmin.roleMaster}</h3>
            {masters === 1 ? (
                <p className="inline-feedback inline-feedback--success">{t.setup.masterReady}</p>
            ) : masters > 1 ? (
                <p className="form-error" role="status">{t.setup.masterTwice(String(masters))}</p>
            ) : mayNominate ? (
                <>
                    <p className="form-error" role="status">{t.setup.masterMissing}</p>
                    <p className="settings-hint">
                        {candidates.length === 0 ? t.setup.masterNominationEmpty : t.setup.masterNominationHint}
                    </p>
                    <ul className="my-character__past-list">
                        {candidates.map((member) => (
                            <li key={member.user_id}>
                                <span>{member.display_name ?? member.username ?? member.user_id}</span>
                                <button type="button" disabled={actions.busy}
                                    onClick={() => void actions.nominateDm(member.user_id)}>
                                    {t.setup.nominateMaster}
                                </button>
                            </li>
                        ))}
                    </ul>
                    {actions.error && <p className="form-error" role="alert">{actions.error}</p>}
                </>
            ) : (
                <p className="settings-hint">{t.setup.masterMissing}</p>
            )}
        </section>
    );
}

/**
 * The form, or the campaign it already made.
 *
 * A table that has a campaign is not asked to make another, it is offered the
 * chance to correct the one it has — and the button carries the loud style only
 * while something on it is still owed.
 */
function CampaignStep({
    guildId, readOnly, existing, needsAction, onCreated,
}: {
    guildId: string;
    readOnly: boolean;
    existing: CampaignSummary | undefined;
    needsAction: boolean;
    onCreated: (campaignId: number) => void;
}) {
    const t = useT();
    const [editing, setEditing] = useState(false);

    if (existing && !editing) {
        return (
            <>
                <p className="settings-hint">{t.setup.campaignAlready(existing.name)}</p>
                {/* No button at all to somebody who cannot press it: a disabled
                    control is an invitation withdrawn, and the banner above has
                    already said whose the world is. */}
                {!readOnly && (
                    <button
                        type="button"
                        className={needsAction ? 'primary' : undefined}
                        onClick={() => setEditing(true)}
                    >
                        {t.setup.campaignEdit}
                    </button>
                )}
            </>
        );
    }

    return (
        <CampaignForm
            guildId={guildId}
            readOnly={readOnly}
            existing={existing}
            needsAction={needsAction}
            onSaved={(campaignId) => {
                setEditing(false);
                if (!existing) onCreated(campaignId);
            }}
            {...(existing ? { onCancel: () => setEditing(false) } : {})}
        />
    );
}

/**
 * Who is in voice right now, and whether the Bard could name them.
 *
 * `$listen` records the people in the channel and skips the ones it cannot
 * attribute, so a session started with two nameless voices comes back with two
 * holes in the transcript — and the table finds out afterwards. This is the same
 * question asked before the session instead of after.
 *
 * Every voice channel of the server is in here, not just the one that will be
 * recorded — the page cannot know which that is, because `$listen` settles it
 * from where the master is standing at the moment it runs. So each row names its
 * channel and the reader picks: without it, the people idling in another channel
 * show up as nameless voices and read as a problem with this table.
 *
 * Nobody in voice is not a problem to report: it is a Tuesday afternoon.
 */
function VoiceRoster({ campaignId }: { campaignId: string }) {
    const t = useT();
    const voice = useVoiceTable(campaignId);
    const present = voice.data?.present ?? [];

    if (present.length === 0) return null;

    return (
        <section className="setup-checklist" aria-label={t.setup.voiceTitle}>
            <h2>{t.setup.voiceTitle}</h2>
            <p className="settings-hint">{t.setup.voiceHint}</p>
            <ul className="setup-checklist__list">
                {present.map((person) => (
                    <li
                        key={person.user_id}
                        className={`setup-checklist__row is-${person.has_character ? 'done' : 'missing'}`}
                    >
                        <Icon
                            name={person.has_character ? 'check' : 'error'}
                            className="setup-checklist__icon"
                        />
                        <span className="setup-checklist__label">
                            {person.display_name ?? person.user_id}
                        </span>
                        <span className="setup-checklist__detail">
                            {person.channel_name} ·{' '}
                            {person.has_character ? t.setup.voiceReady : t.setup.voiceMissing}
                        </span>
                    </li>
                ))}
            </ul>
        </section>
    );
}

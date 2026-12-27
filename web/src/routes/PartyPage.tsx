import { Link } from 'react-router-dom';
import { useCampaign } from '../context/CampaignContext';
import { useCampaignMembership, useCampaignPermissions, useCharacterActions, useMe, useMyCharacters, useParty } from '../api/hooks';
import { useT } from '../i18n';
import { Empty, ErrorState, Loading } from '../components/StateViews';
import { AlignmentPair } from '../components/AlignmentBar';
import { AlignmentCell } from '../components/AlignmentCell';
import { Badge } from '../components/Badge';
import type { PartyMember } from '../api/types';
import { EntityThumbnail } from '../components/EntityMedia';
import { ConfirmModal } from '../components/ConfirmModal';
import { Icon } from '../components/icons';
import { useState } from 'react';

function initialsOf(name: string | null): string {
    const initials = (name ?? '?')
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .map((word) => word[0] ?? '')
        .join('')
        .toUpperCase();
    return initials || '?';
}

function Portrait({ name, image }: { name: string | null; image?: PartyMember['image'] }) {
    if (image) return <EntityThumbnail image={image} icon="characters" shape="portrait" zoomable />;
    return (
        <span className="monogram" aria-hidden="true">
            {initialsOf(name)}
        </span>
    );
}

function MemberCard({ member, base, playing }: { member: PartyMember; base: string; playing: boolean }) {
    const t = useT();
    const details = [member.race, member.class].filter(Boolean).join(' · ');

    return (
        <li className="member-card">
            <Portrait name={member.name} image={member.image} />
            <div className="member-body">
                <div className="member-head">
                    <Link to={`${base}/characters/${member.shortId}`} className="card-title">
                        {member.name ?? member.userId}
                    </Link>
                    {playing && <Badge tone="accent">{t.characterSheet.minePlaying}</Badge>}
                    {/* The same nine affiliations the faction sheet shows, and the
                        same reason to translate them: `MEMBER` in capitals beside
                        a localised page is the enum leaking through. */}
                    {member.role && (
                        <Badge tone="neutral">
                            {member.role in t.factionRoles
                                ? t.factionRoles[member.role as keyof typeof t.factionRoles]
                                : member.role}
                        </Badge>
                    )}
                    {!member.hasBio && <Badge tone="warning">{t.party.noBio}</Badge>}
                </div>
                {details && <div className="card-meta">{details}</div>}
                <AlignmentCell
                    moral={member.alignment.moral.label}
                    ethical={member.alignment.ethical.label}
                />
            </div>
        </li>
    );
}

export function PartyPage() {
    const { guildId, campaignId } = useCampaign();
    const { data: party, isLoading, isError, error } = useParty(campaignId);
    // Who the viewer is AT THIS TABLE. A member card carries the faction
    // affiliation, which is a different thing wearing the same word, so the
    // campaign role had nowhere to appear on the page it belongs to.
    const { role } = useCampaignPermissions(campaignId);
    const { data: me } = useMe();
    const membership = useCampaignMembership(campaignId);
    const mine = useMyCharacters(campaignId);
    const characterActions = useCharacterActions(campaignId);
    const [ending, setEnding] = useState<'DEAD' | 'RETIRED' | null>(null);
    const t = useT();

    const base = `/guilds/${guildId}/campaigns/${campaignId}`;
    const current = mine.data?.find((character) => character.status === 'ACTIVE');
    const currentMember = party?.members.find((member) => member.shortId === current?.short_id);

    // The roster can fail to load and the sheet still has to be reachable: this is
    // the page the bot names when it refuses to record for want of a character, so
    // an early return here leaves that person with no way in at all.
    return (
        <div>
            <div className="page-heading">
                <h1>{party?.name ?? t.overview.party}</h1>
                {role && (
                    <Badge tone={role === 'MASTER' ? 'success' : 'neutral'}>
                        {role === 'MASTER' ? t.campaignAdmin.roleMaster : t.campaignAdmin.rolePlayer}
                    </Badge>
                )}
            </div>

            {isLoading && <Loading />}
            {(isError || (!isLoading && !party)) && <ErrorState error={error} />}

            {party && (
                <>
                    <p className="subtitle">
                        {party.alignmentSource === 'faction' ? t.party.fromFaction : t.party.fromCampaign}
                    </p>

                    <section className="party-alignment">
                        <h2>{t.party.groupAlignment}</h2>
                        <AlignmentPair alignment={party.alignment} />
                    </section>

                    {party.dm && (
                        <section className="party-dm" aria-labelledby="party-dm-title">
                            <h2 id="party-dm-title">{t.party.campaignDm}</h2>
                            <p>
                                <strong>{party.dm.displayName ?? party.dm.username ?? party.dm.userId}</strong>
                            </p>
                        </section>
                    )}

                    {/* The sidebar has one entry for the party and the characters
                        list, so the full list — past characters, merging — is
                        reached from here. */}
                    <div className="section-head">
                        <h2>{t.party.members}</h2>
                        <Link to={`${base}/characters`}>{t.nav.seeAll}</Link>
                    </div>
                    {party.members.length === 0 ? (
                        <Empty message={t.party.noMembers} />
                    ) : (
                        <ul className="member-list">
                            {party.members.map((member) => (
                                <MemberCard key={member.userId} member={member} base={base} playing={member.userId === me?.id} />
                            ))}
                        </ul>
                    )}
                </>
            )}

            {membership.data?.role === 'PLAYER' && (
                <section className="my-character character-collection">
                    <h2>{t.characterSheet.mineTitle}</h2>
                    <p className="settings-hint">{t.characterSheet.mineHint}</p>
                    <div className="character-current-grid">
                        {currentMember && (
                            <ul className="member-list">
                                <MemberCard member={currentMember} base={base} playing />
                            </ul>
                        )}
                        <Link className="character-create-tile" to={`${base}/characters/new`}>
                            <Icon name="plus" />
                            <span>{t.characterSheet.create}</span>
                        </Link>
                    </div>

                    {/* Named in the heading, so death and retirement cannot be read as
                        acting on anyone else. */}
                    {current && (
                        <div className="character-collection__group" role="group" aria-labelledby="character-ending-question">
                            <h3 id="character-ending-question">{t.characterSheet.succeedFor(current.character_name ?? '')}</h3>
                            <p className="settings-hint">{t.characterSheet.succeedHint}</p>
                            <div className="entity-detail-actions">
                                <button type="button" className="danger-button" onClick={() => setEnding('DEAD')}>{t.characterSheet.succeedDead}</button>
                                <button type="button" onClick={() => setEnding('RETIRED')}>{t.characterSheet.succeedRetired}</button>
                            </div>
                        </div>
                    )}

                    {(mine.data ?? []).some((character) => character.status === 'INACTIVE') && (
                        <div className="character-collection__group">
                            <h3>{t.characterSheet.statusInactive}</h3>
                            <ul className="my-character__past-list">
                                {(mine.data ?? []).filter((character) => character.status === 'INACTIVE').map((character) => (
                                    <li key={character.id}>
                                        {character.short_id
                                            ? <Link to={`${base}/characters/${character.short_id}`}>{character.character_name}</Link>
                                            : character.character_name}
                                        <button type="button" disabled={characterActions.busy || !character.short_id}
                                            onClick={() => character.short_id && void characterActions.activateOwn(character.short_id)}>
                                            {t.characterSheet.makeCurrent}
                                        </button>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    )}

                    {(mine.data ?? []).some((character) => character.status === 'DEAD' || character.status === 'RETIRED') && (
                        <div className="character-collection__group">
                            <h3>{t.fields.history}</h3>
                            <p className="settings-hint">{t.characterSheet.bringBackHint}</p>
                            <ul className="my-character__past-list">
                                {(mine.data ?? []).filter((character) => character.status === 'DEAD' || character.status === 'RETIRED').map((character) => (
                                    <li key={character.id}>
                                        {character.short_id
                                            ? <Link to={`${base}/characters/${character.short_id}`}>{character.character_name}</Link>
                                            : character.character_name}
                                        <Badge tone={character.status === 'DEAD' ? 'danger' : 'neutral'}>
                                            {character.status === 'DEAD' ? t.characterSheet.statusDead : t.characterSheet.statusRetired}
                                        </Badge>
                                        {/* Nothing is final at this table, death included. */}
                                        <button type="button" disabled={characterActions.busy || !character.short_id}
                                            onClick={() => character.short_id && void characterActions.activateOwn(character.short_id)}>
                                            {t.characterSheet.bringBack}
                                        </button>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    )}

                </section>
            )}

            <ConfirmModal
                open={ending !== null}
                title={t.characterSheet.succeedTitle}
                question={t.characterSheet.succeedConfirm(current?.character_name ?? '')}
                busy={characterActions.busy}
                error={characterActions.error}
                confirmLabel={ending === 'RETIRED' ? t.characterSheet.succeedRetired : t.characterSheet.succeedDead}
                busyLabel={t.characterSheet.succeedTitle}
                onClose={() => setEnding(null)}
                onConfirm={async () => {
                    const status = ending ?? 'DEAD';
                    const ended = await characterActions.succeedOwn(status);
                    if (ended) setEnding(null);
                }}
            />
        </div>
    );
}

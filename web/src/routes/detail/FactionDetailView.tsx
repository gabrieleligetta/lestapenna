import { useState, type FormEvent } from 'react';
import { ReferenceImagesPanel } from '../../components/ReferenceImagesPanel';
import { EntityDetailHeader } from '../../components/EntityDetailHeader';
import { Link } from 'react-router-dom';
import {
    useCampaignEntityList,
    useFactionDetail,
    useFactionMemberMutations,
    useFactionMembers,
} from '../../api/hooks';
import { useLocale, useT } from '../../i18n';
import { Empty, ErrorState, Loading } from '../../components/StateViews';
import { AlignmentPair } from '../../components/AlignmentBar';
import { ReputationMeter } from '../../components/ReputationMeter';
import { Badge, type BadgeTone } from '../../components/Badge';
import { Icon, type IconName } from '../../components/icons';
import { FieldList } from '../../components/FieldList';
import { FACTION_ROLES_BY_KIND, type EntityType, type FactionMember } from '../../api/types';
import { StatusBadge } from '../../components/StatusBadge';
import { Modal } from '../../components/Modal';
import { ConfirmModal } from '../../components/ConfirmModal';
import { FormFeedback } from '../../components/FormFeedback';
import { SearchInput } from '../../components/SearchInput';
import { FactionRebuildPanel } from '../../components/FactionRebuildPanel';
import { entityDisplayName, formatCellValue } from '../entityConfig';

/**
 * How each affiliation reads, from the existing icon set.
 *
 * The nine values are `AffiliationRole` on the server. They used to reach the
 * page as the bare enum — PRESENCE, LEADER, ALLY in capitals in the middle of
 * an Italian sentence — because nothing translated them on the way out.
 */
const ROLE_PRESENTATION: Record<string, { icon: IconName; tone: BadgeTone }> = {
    LEADER: { icon: 'characters', tone: 'accent' },
    MEMBER: { icon: 'party', tone: 'neutral' },
    ALLY: { icon: 'heart', tone: 'success' },
    ENEMY: { icon: 'war', tone: 'danger' },
    CONTROLLED: { icon: 'politics', tone: 'neutral' },
    HQ: { icon: 'servers', tone: 'accent' },
    PRESENCE: { icon: 'locations', tone: 'neutral' },
    HOSTILE: { icon: 'flame', tone: 'danger' },
    PRISONER: { icon: 'sealed', tone: 'warning' },
};

/** NPCs and locations have their own pages; a PC links to its character sheet. */
function memberHref(member: FactionMember, base: string): string | null {
    if (member.entityType === 'npc' && member.shortId) return `${base}/npcs/${member.shortId}`;
    if (member.entityType === 'location' && member.shortId) return `${base}/locations/${member.shortId}`;
    // By the character's own id, like the two above: it used to be the player's
    // Discord id, which stopped naming one character once they could have two.
    if (member.entityType === 'pc' && member.shortId) return `${base}/characters/${member.shortId}`;
    return null;
}

export function FactionDetailView({ campaignId, base, shortId, events, canWrite, actions }: {
    campaignId: string;
    base: string;
    shortId: string;
    /** The faction history: it used to not appear in this view at all. */
    events: React.ReactNode;
    canWrite: boolean;
    actions?: React.ReactNode;
}) {
    const t = useT();
    const { locale } = useLocale();
    const { data: faction, isLoading, isError, error } = useFactionDetail(campaignId, shortId);
    const {
        data: members,
        isLoading: membersLoading,
        isError: membersIsError,
        error: membersError,
        refetch: refetchMembers,
    } = useFactionMembers(campaignId, shortId);

    if (isLoading) return <Loading />;
    if (isError || !faction) return <ErrorState error={error} />;

    return (
        <div className="detail-split">
            <div>
                <EntityDetailHeader
                    kicker={t.entities.factions}
                    title={faction.name}
                    actions={actions}
                    badges={(
                        <>
                            <Badge tone="neutral">{faction.type}</Badge>
                            <StatusBadge status={faction.status} />
                            {faction.is_party === 1 && <Badge tone="accent">{t.overview.party}</Badge>}
                        </>
                    )}
                />

                {faction.description && <p>{faction.description}</p>}
                <FactionRebuildPanel campaignId={campaignId} shortId={shortId} canWrite={canWrite} />

                {/* The party has no standing with itself. */}
                {faction.is_party === 0 && (
                    <section>
                        <h2>{t.reputation.label}</h2>
                        <ReputationMeter level={faction.reputation} />
                    </section>
                )}

                <section>
                    <h2>{t.fields.alignment}</h2>
                    <AlignmentPair alignment={faction.alignment} />
                </section>

                {/* The livery: what a member of this faction is drawn wearing.
                    It lives here because that is where it is described, and no
                    search for a member's own name would ever reach it. */}
                <ReferenceImagesPanel
                    campaignId={campaignId}
                    scope="faction"
                    scopeKey={shortId}
                    canEdit={canWrite}
                />

                {/* The counts used to sit here, next to the members and places they counted. */}
                <FieldList
                    fields={[
                        { key: 'updated', label: t.fields.updated, value: formatCellValue(faction.last_updated, 'last_updated', locale) },
                    ]}
                />
            </div>

            <div>
                {membersLoading ? (
                    <Loading />
                ) : membersIsError && !members ? (
                    <ErrorState error={membersError} onRetry={() => refetchMembers()} />
                ) : (
                    <>
                        <FactionMembersSection
                            campaignId={campaignId}
                            base={base}
                            factionShortId={shortId}
                            title={t.party.members}
                            addLabel={t.factionMembers.add}
                            kinds={['npc', 'pc']}
                            members={(members?.items ?? []).filter((member) => member.entityType !== 'location')}
                            canWrite={canWrite}
                        />
                        <FactionMembersSection
                            campaignId={campaignId}
                            base={base}
                            factionShortId={shortId}
                            title={t.factionMembers.places}
                            addLabel={t.factionMembers.addPlace}
                            kinds={['location']}
                            members={(members?.items ?? []).filter((member) => member.entityType === 'location')}
                            canWrite={canWrite}
                        />
                    </>
                )}
            </div>

            {events}
        </div>
    );
}

type MemberKind = FactionMember['entityType'];

const LIST_BY_KIND: Record<MemberKind, EntityType> = { npc: 'npcs', pc: 'characters', location: 'locations' };

function roleLabel(t: ReturnType<typeof useT>, role: string): string {
    return role in t.factionRoles ? t.factionRoles[role as keyof typeof t.factionRoles] : role;
}

/**
 * One group of memberships — people, or the places the faction holds — with
 * the controls to add one, change a role and end one when the viewer can write.
 */
function FactionMembersSection({ campaignId, base, factionShortId, title, addLabel, kinds, members, canWrite }: {
    campaignId: string;
    base: string;
    factionShortId: string;
    title: string;
    addLabel: string;
    kinds: MemberKind[];
    members: FactionMember[];
    canWrite: boolean;
}) {
    const t = useT();
    const [editing, setEditing] = useState<{ member: FactionMember | null } | null>(null);
    const [removing, setRemoving] = useState<FactionMember | null>(null);
    const { removeMember, busy, error, setError } = useFactionMemberMutations(campaignId, factionShortId);

    async function confirmRemove() {
        if (!removing?.shortId) return;
        if (await removeMember(removing.entityType, removing.shortId)) setRemoving(null);
    }

    return (
        <section className="faction-members-section">
            <div className="faction-members-section__head">
                <h2>{title}</h2>
                {canWrite && (
                    <button type="button" onClick={() => setEditing({ member: null })}>
                        <Icon name="plus" />
                        {addLabel}
                    </button>
                )}
            </div>
            {members.length > 0 ? (
                <ul className="faction-members">
                    {members.map((member) => {
                        const href = memberHref(member, base);
                        // An unknown role is still shown, as itself: a value the
                        // extraction invented is worth seeing, not swallowing.
                        const presentation = ROLE_PRESENTATION[member.role];
                        return (
                            <li key={`${member.entityType}-${member.shortId ?? member.name}`}>
                                {/* Members used to render as the literal 'ID:7' for characters. */}
                                {href
                                    ? <Link to={href}>{member.name ?? '—'}</Link>
                                    : <span>{member.name ?? '—'}</span>}
                                {member.isManual && (
                                    <span className="event-manual" title={t.factionMembers.manual}>
                                        <Icon name="edit" />
                                        <span className="visually-hidden">{t.factionMembers.manual}</span>
                                    </span>
                                )}
                                <Badge tone={presentation?.tone ?? 'neutral'}>
                                    {presentation && <Icon name={presentation.icon} className="badge-icon" />}
                                    {roleLabel(t, member.role)}
                                </Badge>
                                {canWrite && member.shortId && (
                                    <div className="row-actions">
                                        <button
                                            type="button"
                                            className="icon-button"
                                            aria-label={`${t.factionMembers.editRole}: ${member.name ?? ''}`}
                                            title={t.factionMembers.editRole}
                                            onClick={() => setEditing({ member })}
                                        >
                                            <Icon name="edit" />
                                        </button>
                                        <button
                                            type="button"
                                            className="icon-button icon-button--danger"
                                            aria-label={`${t.factionMembers.remove}: ${member.name ?? ''}`}
                                            title={t.factionMembers.remove}
                                            onClick={() => {
                                                setError(null);
                                                setRemoving(member);
                                            }}
                                        >
                                            <Icon name="trash" />
                                        </button>
                                    </div>
                                )}
                            </li>
                        );
                    })}
                </ul>
            ) : (
                <Empty />
            )}

            {editing && (
                <FactionMemberEditor
                    campaignId={campaignId}
                    factionShortId={factionShortId}
                    title={editing.member ? t.factionMembers.editRole : addLabel}
                    kinds={kinds}
                    member={editing.member}
                    taken={members}
                    onClose={() => setEditing(null)}
                />
            )}
            <ConfirmModal
                open={removing !== null}
                title={t.factionMembers.remove}
                question={t.factionMembers.confirmRemove(removing?.name ?? '')}
                busy={busy}
                error={error}
                confirmLabel={t.factionMembers.remove}
                busyLabel={t.crud.saving}
                onConfirm={() => void confirmRemove()}
                onClose={() => setRemoving(null)}
            />
        </section>
    );
}

/**
 * Adds a membership, or changes the role and notes of one. The candidates are
 * searched on the server, since a campaign's NPCs outgrow a single page.
 */
function FactionMemberEditor({ campaignId, factionShortId, title, kinds, member, taken, onClose }: {
    campaignId: string;
    factionShortId: string;
    title: string;
    kinds: MemberKind[];
    member: FactionMember | null;
    /** Already members: not offered again. */
    taken: FactionMember[];
    onClose: () => void;
}) {
    const t = useT();
    const { setMember, busy, error } = useFactionMemberMutations(campaignId, factionShortId);
    const [kind, setKind] = useState<MemberKind>(member?.entityType ?? kinds[0]);
    const [query, setQuery] = useState('');
    const [picked, setPicked] = useState(member?.shortId ?? '');
    const [role, setRole] = useState(member?.role ?? FACTION_ROLES_BY_KIND[kinds[0]][1] ?? FACTION_ROLES_BY_KIND[kinds[0]][0]);
    const [notes, setNotes] = useState(member?.notes ?? '');
    const roles = FACTION_ROLES_BY_KIND[kind];

    const { data: candidates, isLoading } = useCampaignEntityList(campaignId, LIST_BY_KIND[kind], { q: query, limit: 100 });
    const takenIds = new Set(taken.filter((m) => m.entityType === kind).map((m) => m.shortId));
    const options = (candidates?.items ?? [])
        .filter((row) => row.short_id && !takenIds.has(String(row.short_id)))
        .map((row) => ({
            shortId: String(row.short_id),
            name: kind === 'pc' ? String(row.character_name ?? row.name ?? '') : entityDisplayName(row, LIST_BY_KIND[kind]),
        }));

    function changeKind(next: MemberKind) {
        setKind(next);
        setPicked('');
        if (!FACTION_ROLES_BY_KIND[next].includes(role)) setRole(FACTION_ROLES_BY_KIND[next][0]);
    }

    async function submit(event: FormEvent) {
        event.preventDefault();
        const shortId = member?.shortId ?? picked;
        if (busy || !shortId) return;
        if (await setMember({ entityType: kind, shortId, role, notes })) onClose();
    }

    return (
        <Modal open onClose={() => !busy && onClose()} title={title}>
            <form className="entity-editor" onSubmit={(event) => void submit(event)}>
                <h2>{title}</h2>
                {member ? (
                    <p>{member.name}</p>
                ) : (
                    <>
                        {kinds.length > 1 && (
                            <label>
                                <span>{t.factionMembers.kind}</span>
                                <select value={kind} disabled={busy} onChange={(e) => changeKind(e.currentTarget.value as MemberKind)}>
                                    {kinds.map((value) => (
                                        <option key={value} value={value}>{t.entities[LIST_BY_KIND[value] as keyof typeof t.entities]}</option>
                                    ))}
                                </select>
                            </label>
                        )}
                        <SearchInput id="faction-member-search" value={query} onChange={setQuery} label={t.factionMembers.search} />
                        {isLoading ? (
                            <Loading />
                        ) : options.length === 0 ? (
                            <p className="field-hint">{t.factionMembers.noResults}</p>
                        ) : (
                            <label>
                                <span>{t.factionMembers.choose}</span>
                                <select required value={picked} disabled={busy} onChange={(e) => setPicked(e.currentTarget.value)}>
                                    <option value="" disabled>{t.factionMembers.choose}</option>
                                    {options.map((option) => (
                                        <option key={option.shortId} value={option.shortId}>{option.name}</option>
                                    ))}
                                </select>
                            </label>
                        )}
                    </>
                )}
                <label>
                    <span>{t.factionMembers.role}</span>
                    <select value={role} disabled={busy} onChange={(e) => setRole(e.currentTarget.value)}>
                        {roles.map((value) => (
                            <option key={value} value={value}>{roleLabel(t, value)}</option>
                        ))}
                    </select>
                </label>
                <label>
                    <span>{t.factionMembers.notes}</span>
                    <input type="text" maxLength={500} value={notes} disabled={busy} onChange={(e) => setNotes(e.currentTarget.value)} />
                </label>
                <p className="field-hint">{t.factionMembers.manual}</p>
                <FormFeedback error={error} />
                <div className="modal-actions">
                    <button type="button" onClick={onClose} disabled={busy}>{t.crud.cancel}</button>
                    <button type="submit" disabled={busy || !(member?.shortId ?? picked)}>
                        {busy ? t.crud.saving : t.crud.save}
                    </button>
                </div>
            </form>
        </Modal>
    );
}

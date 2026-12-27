import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAiJob, useCampaignPermissions, useCharacterActions, useEntityDetail } from '../../api/hooks';
import { useLocale, useT } from '../../i18n';
import { formatCellValue } from '../entityConfig';
import { ErrorState, Loading } from '../../components/StateViews';
import { AlignmentPair } from '../../components/AlignmentBar';
import { Badge } from '../../components/Badge';
import { FieldList } from '../../components/FieldList';
import { DescriptionOwnership } from '../../components/DescriptionOwnership';
import type { Affiliation, CharacterDetail, LocationDetail, NpcDetail } from '../../api/types';
import { StatusBadge } from '../../components/StatusBadge';
import { EntityMedia } from '../../components/EntityMedia';
import { EntityMediaManager } from '../../components/EntityMediaManager';
import { EntityDetailHeader } from '../../components/EntityDetailHeader';
import { EntityProfilePanel } from '../../components/EntityProfilePanel';
import { CharacterForm } from '../../components/CharacterForm';
import { Modal } from '../../components/Modal';
import { AiCostConfirmationModal, type AiCostConfirmation } from '../../components/AiCostConfirmationModal';
import { AiCostIndicator } from '../../components/AiCostIndicator';

/** Shared by every typed detail view: the entity's memberships, linked to their factions. */
export function Affiliations({ factions, base }: { factions: Affiliation[]; base: string }) {
    const t = useT();
    if (factions.length === 0) return null;

    return (
        <section>
            <h2>{t.entities.factions}</h2>
            <ul className="plain-list">
                {factions.map((affiliation) => (
                    <li key={`${affiliation.factionName}-${affiliation.role}`}>
                        {affiliation.factionShortId ? (
                            <Link to={`${base}/factions/${affiliation.factionShortId}`}>{affiliation.factionName}</Link>
                        ) : (
                            affiliation.factionName
                        )}{' '}
                        <span className="card-meta">{affiliation.role}</span>
                    </li>
                ))}
            </ul>
        </section>
    );
}

/** The alignment section: the shared pair of bars under this view's own heading. */
function AlignmentSection({ alignment }: { alignment: NpcDetail['alignment'] }) {
    const t = useT();
    return (
        <section>
            <h2>{t.fields.alignment}</h2>
            <AlignmentPair alignment={alignment} />
        </section>
    );
}

interface ViewProps {
    campaignId: string;
    base: string;
    entityId: string;
    canEditImage: boolean;
    /** The history feed, rendered by the caller so paging state stays in one place. */
    events: React.ReactNode;
    /** Edit and delete, placed by the shared header rather than by each view. */
    actions?: React.ReactNode;
}

export function NpcDetailView({ campaignId, base, entityId, events, canEditImage, actions }: ViewProps) {
    const t = useT();
    const { locale } = useLocale();
    const { data: npc, isLoading, isError, error } = useEntityDetail<NpcDetail>(campaignId, 'npcs', entityId);

    if (isLoading) return <Loading />;
    if (isError || !npc) return <ErrorState error={error} />;

    return (
        <div className="detail-split">
            <div>
                <EntityDetailHeader
                    kicker={t.entities.npcs}
                    title={npc.name}
                    actions={actions}
                    media={(
                        <div className="entity-media-stack">
                            <EntityMedia
                                image={npc.image}
                                icon="npcs"
                                campaignId={campaignId}
                                entityType="npc"
                                entityId={entityId}
                            />
                        </div>
                    )}
                    badges={(
                        <>
                            <StatusBadge status={npc.status} />
                            {npc.role && <Badge tone="neutral">{npc.role}</Badge>}
                        </>
                    )}
                />
                <EntityProfilePanel
                    campaignId={campaignId}
                    entityType="npc"
                    entityId={entityId}
                    canEdit={canEditImage}
                />
                <EntityMediaManager
                    campaignId={campaignId}
                    entityType="npc"
                    entityId={entityId}
                    image={npc.image}
                    canEdit={canEditImage}
                />
                {npc.description && <p>{npc.description}</p>}
                {npc.description && <DescriptionOwnership isManual={npc.description_is_manual} />}
                <AlignmentSection alignment={npc.alignment} />
                <Affiliations factions={npc.factions} base={base} />
                <FieldList
                    fields={[
                        { key: 'aliases', label: t.fields.name, value: npc.aliases },
                        { key: 'updated', label: t.fields.updated, value: formatCellValue(npc.last_updated, 'last_updated', locale) },
                    ]}
                />
            </div>
            <div>{events}</div>
        </div>
    );
}

export function LocationDetailView({ campaignId, base, entityId, events, canEditImage, actions }: ViewProps) {
    const t = useT();
    const { locale } = useLocale();
    const { data: location, isLoading, isError, error } = useEntityDetail<LocationDetail>(
        campaignId,
        'locations',
        entityId,
    );

    if (isLoading) return <Loading />;
    if (isError || !location) return <ErrorState error={error} />;

    return (
        <div className="detail-split">
            <div>
                <EntityDetailHeader
                    className="entity-detail-header--location"
                    kicker={t.entities.locations}
                    title={location.micro_location}
                    subtitle={location.macro_location}
                    actions={actions}
                    media={(
                        <div className="entity-media-stack entity-media-stack--landscape">
                            <EntityMedia
                                image={location.image}
                                icon="locations"
                                shape="landscape"
                                campaignId={campaignId}
                                entityType="location"
                                entityId={entityId}
                            />
                        </div>
                    )}
                />
                <EntityProfilePanel
                    campaignId={campaignId}
                    entityType="location"
                    entityId={entityId}
                    canEdit={canEditImage}
                />
                <EntityMediaManager
                    campaignId={campaignId}
                    entityType="location"
                    entityId={entityId}
                    image={location.image}
                    canEdit={canEditImage}
                />
                {location.description && <p>{location.description}</p>}
                {location.description && <DescriptionOwnership isManual={location.description_is_manual} />}
                <Affiliations factions={location.factions} base={base} />
                <FieldList fields={[{ key: 'updated', label: t.fields.updated, value: formatCellValue(location.last_updated, 'last_updated', locale) }]} />
            </div>
            <div>{events}</div>
        </div>
    );
}

export function CharacterDetailView({
    campaignId, base, entityId, events, actions, viewerId,
}: ViewProps & { viewerId?: string | null }) {
    const t = useT();
    const characterQuery = useEntityDetail<CharacterDetail>(
        campaignId,
        'characters',
        entityId,
    );
    const { data: character, isLoading, isError, error, refetch: refetchCharacter } = characterQuery;
    const permissions = useCampaignPermissions(campaignId);
    const characterActions = useCharacterActions(campaignId);
    const [editing, setEditing] = useState(false);
    const [confirmation, setConfirmation] = useState<AiCostConfirmation | null>(null);
    const [bioJobId, setBioJobId] = useState<string | null>(null);
    const bioJob = useAiJob(campaignId, bioJobId);

    useEffect(() => {
        if (bioJob.data?.status === 'succeeded') {
            setBioJobId(null);
            void refetchCharacter();
        }
        if (bioJob.data && ['failed', 'discarded', 'cancelled', 'expired'].includes(bioJob.data.status)) {
            setBioJobId(null);
        }
    }, [bioJob.data, refetchCharacter]);

    if (isLoading) return <Loading />;
    if (isError || !character) return <ErrorState error={error} />;

    // Your own characters stay yours to illustrate even if you are not at the
    // table any more — the ones you no longer play included. The URL no longer
    // answers this: it carries the character, not the person.
    const mine = permissions.role === 'MASTER' || (!!viewerId && viewerId === character.userId);

    // Characters aren't a CRUD entity type, so `actions` from the parent is
    // always null; this is the character sheet's own equivalent, built here
    // instead of below the header — the same top-right corner every other
    // entity type's Edit/Delete lives in, per EntityDetailHeader's own reason
    // for existing.
    const characterActionsNode = mine && (
        <>
            {/* The owner can bring any past character back — fallen and
                retired included — from the sheet they landed on. */}
            {character.status !== 'ACTIVE' && viewerId === character.userId && character.short_id && (
                <button
                    type="button"
                    className="primary"
                    disabled={characterActions.busy}
                    onClick={async () => {
                        if (await characterActions.activateOwn(character.short_id!)) await refetchCharacter();
                    }}
                >
                    {character.status === 'INACTIVE' ? t.characterSheet.makeCurrent : t.characterSheet.bringBack}
                </button>
            )}
            <button type="button" onClick={() => setEditing(true)}>
                {t.crud.edit}
            </button>
            <span className="ai-cost-action">
                <button
                    type="button"
                    disabled={character.description_is_manual || characterActions.busy || bioJobId !== null}
                    onClick={async () => {
                        const estimate = await characterActions.estimateBio(entityId);
                        if (!estimate?.will_invoke_ai) return;
                        setConfirmation({
                            action: t.characterSheet.regenerate,
                            scope: character.character_name ?? '',
                            provider: estimate.provider,
                            model: estimate.model,
                            tokens: null,
                            billable: true,
                            estimatedCostEur: null,
                            estimatedCostUsd: null,
                        });
                    }}
                >
                    {bioJobId ? t.characterSheet.regenerating : t.characterSheet.regenerate}
                </button>
                <AiCostIndicator label={t.aiCost.indicatorLabel} description={t.aiCost.indicatorDescription} />
            </span>
        </>
    );

    return (
        <div className="detail-split">
            <div>
                <EntityDetailHeader
                    kicker={t.entities.characters}
                    title={character.character_name}
                    actions={characterActionsNode || actions}
                    media={(
                        <div className="entity-media-stack">
                            <EntityMedia
                                image={character.image}
                                icon="characters"
                                campaignId={campaignId}
                                entityType="character"
                                entityId={entityId}
                            />
                        </div>
                    )}
                    badges={(
                        <>
                            {character.status === 'ACTIVE' && viewerId === character.userId && (
                                <Badge tone="accent">{t.characterSheet.minePlaying}</Badge>
                            )}
                            {character.status !== 'ACTIVE' && (
                                <Badge tone={character.status === 'DEAD' ? 'danger' : 'neutral'}>
                                    {character.status === 'DEAD'
                                        ? t.characterSheet.statusDead
                                        : character.status === 'INACTIVE'
                                            ? t.characterSheet.statusInactive
                                            : t.characterSheet.statusRetired}
                                </Badge>
                            )}
                            {character.race && <Badge tone="neutral">{character.race}</Badge>}
                            {character.class && <Badge tone="neutral">{character.class}</Badge>}
                        </>
                    )}
                />
                {/* A dialog like every other entity editor: inline, the form pushed the
                    appearance panel down and sat in half the column on a wide screen. */}
                <Modal open={editing && mine} onClose={() => !characterActions.busy && setEditing(false)} title={t.characterSheet.editSheet}>
                    <CharacterForm
                        title={t.characterSheet.editSheet}
                        initial={character}
                        busy={characterActions.busy}
                        error={characterActions.error}
                        submitLabel={t.characterSheet.save}
                        onCancel={() => setEditing(false)}
                        onSubmit={async (value) => {
                            const saved = await characterActions.saveSheet(entityId, value);
                            if (saved) {
                                setEditing(false);
                                await refetchCharacter();
                            }
                        }}
                    />
                </Modal>
                <EntityProfilePanel
                    campaignId={campaignId}
                    entityType="character"
                    entityId={entityId}
                    canEdit={mine}
                />
                <EntityMediaManager
                    campaignId={campaignId}
                    entityType="character"
                    entityId={entityId}
                    image={character.image}
                    canEdit={mine}
                />
                {character.description && <p>{character.description}</p>}
                {character.description && <DescriptionOwnership isManual={character.description_is_manual} />}
                <AlignmentSection alignment={character.alignment} />
                <Affiliations factions={character.factions} base={base} />
                <FieldList
                    fields={[
                        // The player-written foundation the AI must not contradict.
                        { key: 'foundation', label: t.fields.description, value: character.foundation_description },
                    ]}
                />
                <AiCostConfirmationModal
                    open={confirmation !== null}
                    estimate={confirmation}
                    busy={characterActions.busy}
                    onClose={() => setConfirmation(null)}
                    onConfirm={async () => {
                        const started = await characterActions.regenerateBio(entityId);
                        setConfirmation(null);
                        if (started?.job_id) setBioJobId(started.job_id);
                    }}
                />
            </div>
            <div>{events}</div>
        </div>
    );
}

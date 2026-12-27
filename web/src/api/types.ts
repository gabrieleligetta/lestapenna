import type { TarotArcanum } from '../components/tarot';

export interface Me {
    id: string;
    username: string;
    globalName: string | null;
    avatar: string | null;
}

/**
 * What this instance says about itself, readable without a session.
 *
 * A fork changes its own links from the environment, so these cannot be baked
 * into the bundle at build time.
 */
export type DonationPlatform = 'github' | 'kofi';

export interface DonationChannel {
    /** Which platform, so the button can carry that platform's own mark. */
    platform: DonationPlatform;
    url: string;
    /** False when the URL exists but does not accept money yet. */
    active: boolean;
}

export interface AppInfo {
    /** Every channel this instance offers. Empty when it asks for nothing. */
    donations: DonationChannel[];
    repo_url: string;
    license: string;
}

/** A server's deck, as chosen; null anywhere means «you choose». */
export interface DeckChoice {
    motif: 'sun' | 'moon' | 'star' | null;
    ground: number | null;
    metal: 'gold' | 'silver' | null;
}

export interface GuildSummary {
    id: string;
    name: string;
    icon: string | null;
    canManage: boolean;
    /** Existing tables stay readable while an external dependency is repaired. */
    resourceState?: ResourceStatus['state'];
    /**
     * How many campaigns the server holds.
     *
     * A server is drawn as a deck, and choosing it deals one card per campaign
     * — on the click, not on a round trip. Hence the count travelling with the
     * list of servers rather than being asked for a deck at a time.
     */
    campaignCount: number;
    /**
     * What this server still owes before it can be used at all.
     *
     * Two flags rather than one because there are two wizards, and «not
     * configured» is a statement, not an instruction: somebody who pasted a key
     * and stopped has to be sent to the other one, not back to the beginning.
     */
    needsKeys: boolean;
    needsStorage: boolean;
    needsSetup: boolean;
    /**
     * What this server chose its deck to look like.
     *
     * Every field may be null, which means the site draws that part from the
     * server's id — the deck every server had before anyone could choose.
     */
    deck: DeckChoice;
    /**
     * The half of the setup that happens in Discord and cannot be seen from here.
     *
     * Absent on the servers list, which answers about many servers at once and
     * has no use for it; present on a single server, where the setup page reports
     * step by step.
     */
    discord?: {
        commandChannel: boolean;
        summaryChannel: boolean;
        recapEmails: boolean;
    };
}

export interface CampaignSummary {
    id: number;
    name: string;
    isActive: boolean;
    currentYear: number | null;
    currentLocation: { macro: string | null; micro: string | null } | null;
    language: string | null;
    /** The major arcanum the card is drawn as. Dealt at creation, changed in the settings. */
    tarotArcanum: TarotArcanum;
    /** The ground this card is printed on, or null while the site chooses. */
    cardGround: number | null;
    /** Where to fetch the cover thumbnail, or null when the card shows its sigil. */
    coverUrl: string | null;
    /** Whether this caller may change the cover. Decided by the server, never here. */
    canWrite: boolean;
    /** People expected at this table, the one running it included. */
    expectedPlayers: number | null;
    /**
     * Whether the Bard would record into this campaign as it stands: the year,
     * somewhere the party is, and a party name of the table's own. The server's
     * answer, from the same function `$listen` asks — never re-derived here.
     */
    worldConfigured: boolean;
    /**
     * Whether this campaign is ready to be played: its world, the size of the
     * table, everyone at it having a name, and the model its memory is written
     * with. The server's answer, the same one the setup page's last two steps
     * are made of — a campaign that is not ready is marked on its card and
     * opens the setup instead of itself.
     */
    setupComplete: boolean;
    /**
     * Whether the reader may finish setting this campaign up: a master of it, or
     * an administrator of the Discord server. The server's answer — the card of
     * an unfinished campaign leads to its setup for whoever can act on it, and
     * to the campaign itself for everybody else.
     */
    canConfigure: boolean;
    /**
     * How many people run this table: the MASTER seat with a named sheet. One,
     * and only one, is the answer `$listen` accepts. Counted by the server —
     * the party roster carries the role a faction affiliation gives, which is a
     * different thing, and the name on the sheet is whatever the table typed.
     */
    narrators: number;
}

/** The caller's role in the campaign; `null` for anyone not at the table. */
export type CampaignRole = 'MASTER' | 'PLAYER';

export interface CampaignOverview {
    id: number;
    name: string;
    /**
     * Permissions come from the server and must not be re-derived here: being an
     * administrator of the Discord guild and being part of the table are two
     * different things, and only the backend knows the campaign's membership.
     */
    myRole: CampaignRole | null;
    canWrite: boolean;
    canManageMembers: boolean;
    currentYear: number | null;
    currentLocation: { macro: string | null; micro: string | null } | null;
    partyAlignment: { moral: string | null; ethical: string | null };
    party: Array<{
        /** The character. What a link to its sheet carries. */
        shortId: string | null;
        /** The player behind it. */
        userId: string;
        name: string;
        race: string | null;
        class: string | null;
        image?: EntityImage | null;
    }>;
    lastSession: { session_id: string; start_time: number; session_number: number | null; title: string | null } | null;
    counts: {
        sessions: number;
        openQuests: number;
        npcs: number;
        locations: number;
        factions: number;
        inventory: number;
        artifacts: number;
        bestiary: number;
    };
}

export type MoralLabel = 'GOOD' | 'NEUTRAL' | 'EVIL';
export type EthicalLabel = 'LAWFUL' | 'NEUTRAL' | 'CHAOTIC';

/**
 * Alignment as the API computes it. `label` and `cell` are applied server-side
 * from the ±25 thresholds in src/utils/alignmentUtils.ts — the SPA renders them
 * and never re-derives them, or the two surfaces drift apart.
 */
export interface Alignment {
    moral: { score: number; label: MoralLabel };
    ethical: { score: number; label: EthicalLabel };
    cell: string;
}

export interface EntityImage {
    id: string;
    /** True on the one picture the sheet shows; the rest are the gallery. */
    isPrimary?: boolean;
    thumbnailUrl: string;
    displayUrl: string;
    width: number;
    height: number;
    focalX?: number;
    focalY?: number;
    altText: string | null;
    /** Uploaded by hand, or generated. */
    source?: EntityImageSource;
    /**
     * How a generated picture was asked for, and in the person's own words.
     *
     * They are what makes a repeat possible: the panel reopens with this mode
     * selected and this text back in an editable field, so the same request can
     * be run again unchanged or amended first.
     */
    generationMode?: ImageGenerationMode | null;
    generationPrompt?: string | null;
    generationRequest?: ImageGenerationRequest | null;
    referenceRoles?: ReferenceRole[];
    referenceInstruction?: string | null;
    referenceAutoSelect?: boolean;
    updatedAt: number;
}

export type EntityImageSource = 'upload' | 'ai';
export type ImageGenerationMode = 'auto' | 'prompt' | 'mixed';

/** What a portrait will cost, before anything is spent. */
export interface ImageGenerationEstimate {
    mode: ImageGenerationMode;
    provider: string;
    model: string;
    /** The model that writes the brief first, in the modes that use one. */
    text_provider: string | null;
    text_model: string | null;
    billable: boolean;
    /** False when we do not know the rate. That is not the same as free. */
    pricing_available: boolean;
    estimated_cost_usd: number | null;
    estimated_cost_eur: number | null;
    reference_count: number;
    reference_input_cost_included: boolean;
    /** What each `@` name will give the model, decided before anybody pays. */
    cast: CastContribution[];
    /**
     * How many named subjects have never been described and will be analysed
     * first, on the table's own account. Part of the quoted price.
     */
    appearance_analyses: number;
    exchange_rate: AiExchangeRate;
}

/**
 * The species a description can point at with `@`.
 *
 * Four of them can carry a portrait and a recorded appearance; a faction carries
 * the livery its members wear and nothing else; `party` is not a record at all
 * but the table itself, and expands into whoever is sitting at it.
 */
/**
 * A named reference selection, reusable on any subject of the campaign.
 *
 * The per-picture «always use this» flag covers a subject whose look is settled.
 * A preset is the other half: the same arrangement carried onto a different
 * subject — the face from one picture, the palette from another.
 */
export interface ReferencePreset {
    id: string;
    name: string;
    /** Whose look this is; null for a recipe that belongs to no one subject. */
    entity_type: MediaEntityType | null;
    entity_key: string | null;
    entries: ReferenceDirective[];
    created_at: number;
}

/** One subject a scene shows, derived from the names its description pointed at. */
export interface SceneSubject {
    entity_type: 'npc' | 'location' | 'character' | 'artifact' | 'faction';
    entity_key: string;
    name: string;
}

/**
 * A picture of the campaign that belongs to no one entity.
 *
 * No `entityType`/`entityId`: a scene has several subjects and therefore no
 * owner. What it shows is a list, and that is what the gallery filters on.
 */
export interface Scene {
    id: string;
    title: string | null;
    prompt: string | null;
    width: number;
    height: number;
    imageUrl: string;
    subjects: SceneSubject[];
    /**
     * The sessions this picture was drawn from, when it is of a moment that
     * happened. Empty means somebody imagined it.
     */
    record_sessions: string[];
    created_at: number;
}

export interface SceneEstimate {
    provider: string;
    model: string;
    billable: boolean;
    pricing_available: boolean;
    estimated_cost_usd: number | null;
    estimated_cost_eur: number | null;
    reference_count: number;
    reference_input_cost_included: boolean;
    cast: CastContribution[];
    appearance_analyses: number;
    /** Passages of the table's own recordings that mention what was asked for. */
    records_found: number;
    brief_provider: string | null;
    brief_model: string | null;
    exchange_rate: AiExchangeRate;
}

export const MENTION_KINDS = [
    'character',
    'npc',
    'location',
    'artifact',
    // Text only: the bestiary has no gallery and no appearance dossier, so a
    // creature reaches the model as the words its own entry carries.
    'monster',
    'faction',
    'party',
    // One saved arrangement of pictures for a subject: «Astrid in her pyjamas»
    // beside «Astrid». The subject's own mention is its base look.
    'look',
] as const;

export type MentionKind = typeof MENTION_KINDS[number];

/** One row of the list a description picks its names from. */
export interface MentionOption {
    kind: MentionKind;
    key: string;
    /** The campaign's own name, with its spaces. What the list shows. */
    name: string;
    /**
     * What is written after the `@`. Never contains a space: underscores
     * instead, and the real name is put back before the model reads it.
     */
    token: string;
    has_image: boolean;
    has_dossier: boolean;
}

/** A name that was picked, travelling beside the words it appears in. */
export interface PromptMention {
    kind: MentionKind;
    key: string;
    /** The word written after the `@`, exactly as it appears in the text. */
    display: string;
}

export interface CastContribution {
    kind: Exclude<MentionKind, 'party' | 'look'>;
    name: string;
    /**
     * `image` got one of the model's reference slots; `text` only its recorded
     * appearance; `name-only` neither, and will be analysed first.
     */
    contribution: 'image' | 'text' | 'name-only';
}

/** One piece of paid AI work, as the register records it. */
export interface AiJob {
    id: string;
    campaign_id: number;
    guild_id: string;
    kind: 'image' | 'scene' | 'appearance' | 'quest-audit' | 'faction-rebuild' | 'character-bio' | 'ask'
        | 'embedding-reindex'
        /** The one nobody asks for: the system writing the cards the memory still owed. */
        | 'rag-sweep';
    target_type: 'npc' | 'location' | 'character' | 'artifact' | 'monster' | 'campaign';
    /** The public short id — what the sheet's URL carries. */
    target_key: string;
    target_label: string | null;
    requested_by: string;
    status: AiJobStatus;
    error_kind: AiJobErrorKind | null;
    error_message: string | null;
    provider: string | null;
    model: string | null;
    /** Null means unknown, never free. */
    cost_usd: number | null;
    cost_eur: number | null;
    pricing_available: boolean;
    /** True once the provider answered: from here the money is gone. */
    charged: boolean;
    seen_at: number | null;
    /** How many times the provider could not be reached for this job. */
    attempts: number;
    /** When it is due again, while it waits for a provider that was not there. */
    next_attempt_at: number | null;
    created_at: number;
    finished_at: number | null;
    expires_at: number | null;
    result?: Record<string, unknown> | null;
    prompt?: string | null;
}

export type AiJobStatus =
    | 'queued' | 'running' | 'awaiting_review'
    | 'succeeded' | 'discarded' | 'cancelled' | 'failed' | 'expired';

export type AiJobErrorKind =
    | 'refused' | 'reference' | 'not_configured' | 'provider' | 'storage' | 'interrupted' | 'internal';

/** What a POST that starts paid work answers with. */
export interface AiJobAccepted {
    job_id: string;
    status: AiJobStatus;
}

export interface MyAiJobs {
    items: AiJob[];
    unseen_count: number;
    active_count: number;
}

/** Nothing more happens to these on their own. */
export const TERMINAL_AI_JOB_STATUSES: AiJobStatus[] = [
    'succeeded', 'discarded', 'cancelled', 'failed', 'expired',
];

export type MediaEntityType = 'npc' | 'location' | 'character' | 'artifact' | 'monster';

export type TraitSource = 'sheet' | 'history' | 'faction' | 'transcript' | 'rag';
export type TraitConfidence = 'HIGH' | 'MEDIUM' | 'LOW';

/**
 * Where one recorded trait came from.
 *
 * Shown on the sheet, not just stored: a dossier a reader can check a line at a
 * time is the only kind worth drawing a portrait from.
 */
export interface TraitEvidence {
    trait: string;
    quote: string;
    source: TraitSource;
    session_id: string | null;
}

/** What the campaign records about how an entity looks and behaves. */
export type ShotFraming = 'face' | 'bust' | 'half' | 'full' | 'wide' | 'detail' | 'sheet';
export type ShotPose = 'frontal' | 'three_quarter' | 'profile' | 'back' | 'action' | 'seated';
export type ShotLight = 'soft' | 'dramatic' | 'backlit' | 'candlelight' | 'daylight' | 'night';
export type ShotBackground = 'neutral' | 'location' | 'dark' | 'light';

/** How the picture should be taken, as opposed to what is in it. */
export interface ImageShot {
    framing?: ShotFraming | null;
    pose?: ShotPose | null;
    light?: ShotLight | null;
    background?: ShotBackground | null;
}

/** A picture a generation could draw from, for the picker to list. */
export interface ReferenceCandidate {
    id: string;
    /** `scratch` is kept privately for one durable job, then deleted. */
    scope: ReferenceScope | 'scratch';
    imageUrl: string;
    label: string | null;
    roles: ReferenceRole[];
    instruction: string | null;
    auto_selected: boolean;
}

/**
 * The most references any supported image model takes.
 *
 * Mirrors `MAX_REFERENCE_IMAGES_CEILING` on the server. It is deliberately the
 * absolute ceiling and not a per-model figure: the panel does not know which
 * model the campaign has configured, and the estimate — which runs before
 * anybody pays — refuses a list the chosen model cannot take, by name.
 */
export const MAX_REFERENCE_IMAGES = 16;

export const REFERENCE_ROLES = [
    'whole_image',
    'subject_identity',
    'face',
    'body',
    'hair',
    'clothing',
    'armor_equipment',
    'architecture',
    'landscape',
    'materials',
    'form',
    'ornament',
    'wear',
    'pose_composition',
    'background',
    'style',
    'palette',
] as const;

export type ReferenceRole = typeof REFERENCE_ROLES[number];

/**
 * The tags that say "this is the same subject" — mirrors `IDENTITY_ROLES` on the
 * server, which decides from the same list whether a generation has a record of
 * the subject to work from at all. A building's architecture and an artifact's
 * silhouette are their likeness, exactly as a face is a person's.
 */
const IDENTITY_ROLES: readonly ReferenceRole[] = [
    'whole_image', 'subject_identity', 'face', 'body', 'hair', 'architecture', 'form',
];

/** True when at least one chosen picture is a picture *of the subject*. */
export function carriesLikeness(references: Array<{ roles: ReferenceRole[] }>): boolean {
    return references.some((reference) => reference.roles.some((role) => IDENTITY_ROLES.includes(role)));
}

/** Which vocabulary of visible traits a subject has — mirrors SUBJECT_KIND on the server. */
export type SubjectKind = 'person' | 'place' | 'object';

export const SUBJECT_KIND: Record<MediaEntityType, SubjectKind> = {
    npc: 'person',
    character: 'person',
    location: 'place',
    artifact: 'object',
    // A creature is a body with a bearing, not a thing: the person vocabulary.
    monster: 'person',
};

/**
 * The tags worth offering for each kind of subject — mirrors
 * REFERENCE_ROLES_BY_KIND on the server. A ruin has no hair and a sword has no
 * armour; offering the tag anyway only invites a contract that cannot be met.
 * Tags already saved on a picture stay visible whatever kind it now hangs on.
 */
export const REFERENCE_ROLES_BY_KIND: Record<SubjectKind, readonly ReferenceRole[]> = {
    person: [
        'whole_image', 'subject_identity', 'face', 'body', 'hair', 'clothing',
        'armor_equipment', 'pose_composition', 'background', 'style', 'palette',
    ],
    place: [
        'whole_image', 'subject_identity', 'architecture', 'materials', 'landscape',
        'pose_composition', 'style', 'palette',
    ],
    object: [
        'whole_image', 'subject_identity', 'form', 'materials', 'ornament', 'wear',
        'pose_composition', 'background', 'style', 'palette',
    ],
};

export interface ReferenceDirective {
    id: string;
    roles: ReferenceRole[];
    instruction: string | null;
    priority: number;
}

export interface ReferenceManifestEntry extends ReferenceDirective {
    label: string | null;
    scope: ReferenceScope | 'scratch';
}

export interface ImageGenerationRequest {
    mode: ImageGenerationMode;
    prompt: string | null;
    shot: ImageShot | null;
    references: ReferenceManifestEntry[];
}

export interface EntityProfile {
    /** Which vocabulary of visible traits applies. */
    kind: 'person' | 'place' | 'object';
    /** Every field this kind of subject can have, in the order to show them. */
    fields: string[];
    /** The fields a person filled in by hand; an analysis never touches these. */
    manual_fields: string[];
    appearance: Record<string, unknown> | null;
    appearance_text: string | null;
    personality: Record<string, unknown> | null;
    personality_text: string | null;
    evidence: TraitEvidence[];
    confidence: TraitConfidence | null;
    /** Written by hand: a re-analysis leaves it alone. */
    is_manual: boolean;
    provider: string | null;
    model: string | null;
    generated_at: number | null;
    /** The first session that moved past this dossier. Never spends by itself. */
    stale_since_session_id: string | null;
}

export interface EntityProfileEstimate {
    provider: string;
    model: string;
    billable: boolean;
    /** False when we do not know the rate. That is not the same as free. */
    pricing_available: boolean;
    estimated_cost_usd: { min: number; max: number } | null;
    estimated_cost_eur: { min: number; max: number } | null;
}

export type ReferenceScope = 'campaign' | 'faction' | 'entity';

export interface ReferenceImage {
    id: string;
    imageUrl: string;
    scope: ReferenceScope;
    scope_key: string;
    width: number;
    height: number;
    label: string | null;
    roles: ReferenceRole[];
    instruction: string | null;
    auto_select: boolean;
    created_at: number;
}

export type InventoryCategory =
    | 'WEAPON'
    | 'ARMOR'
    | 'CONSUMABLE'
    | 'TOOL'
    | 'MATERIAL'
    | 'TREASURE'
    | 'QUEST_ITEM'
    | 'OTHER';

export const QUEST_STATUSES = ['OPEN', 'IN_PROGRESS', 'COMPLETED', 'FAILED'] as const;
export type QuestStatus = typeof QUEST_STATUSES[number];
export const QUEST_TYPES = ['MAJOR', 'MINOR'] as const;
export type QuestType = typeof QUEST_TYPES[number];

export interface QuestDetail extends EntityRow {
    id: number;
    short_id: string;
    campaign_id: number;
    title: string;
    description: string | null;
    status: QuestStatus;
    type: QuestType;
    created_at: number;
    last_updated: number;
    session_id: string | null;
    is_manual: number;
}

export interface QuestLifecycleSuggestion {
    id: number;
    campaign_id: number;
    quest_id: number | null;
    session_id: string | null;
    proposed_action: 'CREATE' | 'STATUS_CHANGE';
    proposed_title: string;
    proposed_description: string | null;
    proposed_status: QuestStatus;
    proposed_type: QuestType;
    evidence: string;
    confidence: 'HIGH' | 'MEDIUM' | 'LOW';
    status: 'PENDING' | 'APPLIED' | 'DISMISSED';
    created_at: number;
    resolved_at: number | null;
}

export type AiExchangeRate = {
    source: 'ECB' | 'STALE_ECB' | 'UNAVAILABLE';
    usd_per_eur: number | null;
    rate_date: string | null;
    fetched_at: number | null;
};

export interface QuestAuditEstimate {
    status: 'READY' | 'RUNNING' | 'COOLDOWN' | 'NO_SESSIONS' | 'NOTHING_TO_AUDIT';
    will_invoke_ai: boolean;
    billable: boolean;
    pricing_available: boolean;
    provider: string;
    model: string;
    session_count: number;
    open_quest_count: number;
    pending_suggestion_count: number;
    estimated_tokens: {
        input_min: number;
        input_max: number;
        output_min: number;
        output_max: number;
    } | null;
    estimated_cost_usd: { min: number; max: number } | null;
    estimated_cost_eur: { min: number; max: number } | null;
    exchange_rate: AiExchangeRate;
    cooldown_ends_at: number | null;
}

export interface QuestAuditStart {
    /** Null when nothing was worth starting — and nothing was spent. */
    job_id: string | null;
    invoked_ai: boolean;
    skipped_reason: 'COOLDOWN' | 'NOTHING_TO_AUDIT' | null;
}

export interface FactionRebuildEstimate {
    status: 'READY' | 'RUNNING' | 'NO_FRAGMENTS';
    provider: string; model: string; fragment_count: number;
    billable: boolean; pricing_available: boolean;
    estimated_tokens: QuestAuditEstimate['estimated_tokens'];
    estimated_cost_usd: QuestAuditEstimate['estimated_cost_usd'];
    estimated_cost_eur: QuestAuditEstimate['estimated_cost_eur'];
}

export interface FactionRebuildSuggestion {
    id: number; kind: 'MEMBER' | 'REPUTATION';
    entity_type: 'npc' | 'pc' | 'location' | null;
    entity_short_id: string | null; entity_name: string | null;
    role: string | null; session_id: string | null;
    reputation_change: number | null; reason: string | null;
    fragment_id: number; quote: string;
}

export interface PartyMember {
    id: number;
    /** The character. What a link to its sheet carries. */
    shortId: string | null;
    /** The player behind it — one seat, however many characters they have had. */
    userId: string;
    name: string | null;
    race: string | null;
    class: string | null;
    /** Null for a member with no affiliation row — the DM, typically. */
    role: string | null;
    alignment: Alignment;
    hasBio: boolean;
    image?: EntityImage | null;
}

export interface Party {
    dm: {
        userId: string;
        displayName: string | null;
        username: string | null;
    } | null;
    name: string | null;
    factionShortId: string | null;
    alignmentSource: 'faction' | 'campaign';
    alignment: Alignment;
    members: PartyMember[];
}

export type ReputationLevel =
    | 'HOSTILE'
    | 'DISTRUSTFUL'
    | 'COLD'
    | 'NEUTRAL'
    | 'CORDIAL'
    | 'FRIENDLY'
    | 'ALLIED';

export interface FactionDetail {
    short_id: string;
    name: string;
    description: string | null;
    type: string;
    status: string;
    is_party: number;
    alignment: Alignment;
    reputation: ReputationLevel;
    memberCounts: { npcs: number; locations: number; pcs: number };
    last_updated: string | null;
    /** True when a person wrote the description by hand, so the AI never rewrites it. */
    description_is_manual?: boolean;
}

export interface Affiliation {
    factionName: string;
    factionShortId: string | null;
    role: string;
    notes: string | null;
}

export interface NpcDetail {
    short_id: string;
    name: string;
    role: string | null;
    status: string;
    description: string | null;
    aliases: string | null;
    alignment: Alignment;
    factions: Affiliation[];
    last_updated: string | null;
    image?: EntityImage | null;
    /** True when a person wrote the description by hand, so the AI never rewrites it. */
    description_is_manual?: boolean;
}

export interface LocationDetail {
    short_id: string;
    macro_location: string;
    micro_location: string;
    description: string | null;
    factions: Affiliation[];
    last_updated: string | null;
    image?: EntityImage | null;
    /** True when a person wrote the description by hand, so the AI never rewrites it. */
    description_is_manual?: boolean;
}

export interface CharacterDetail {
    /** The character. What the URL carries. */
    short_id: string | null;
    /** The player behind it. */
    userId: string;
    status: 'ACTIVE' | 'INACTIVE' | 'RETIRED' | 'DEAD';
    retired_at: number | null;
    character_name: string | null;
    race: string | null;
    class: string | null;
    description: string | null;
    description_is_manual: boolean;
    foundation_description: string | null;
    alignment: Alignment;
    factions: Affiliation[];
    image?: EntityImage | null;
}

export interface ArtifactDetail extends EntityRow {
    short_id: string;
    name: string;
    description: string | null;
    effects: string | null;
    is_cursed: number;
    curse_description: string | null;
    owner_type: string | null;
    owner_name: string | null;
    location_macro: string | null;
    location_micro: string | null;
    status: string;
    last_updated: string | null;
    image?: EntityImage | null;
}

export interface InventoryDetail extends EntityRow {
    short_id: string;
    item_name: string;
    description: string | null;
    notes: string | null;
    quantity: number;
    category: InventoryCategory;
    acquired_at: number | null;
    last_updated: number | null;
    is_artifact?: boolean;
    artifact_short_id?: string | null;
    artifact_status?: string | null;
    is_cursed?: boolean | null;
    image?: EntityImage | null;
}

export interface FactionMember {
    entityType: 'npc' | 'location' | 'pc';
    name: string | null;
    role: string;
    /** Every species links by short_id, characters included; `userId` says whose character it is. */
    shortId: string | null;
    userId: string | null;
    notes: string | null;
    /** Set by a person: a session neither changes its role nor ends it. */
    isManual: boolean;
}

/** The roles each kind of faction member can hold — the server refuses the others. */
export const FACTION_ROLES_BY_KIND: Record<FactionMember['entityType'], readonly string[]> = {
    npc: ['LEADER', 'MEMBER', 'ALLY', 'ENEMY', 'PRISONER'],
    pc: ['LEADER', 'MEMBER', 'ALLY', 'ENEMY', 'PRISONER'],
    location: ['HQ', 'PRESENCE', 'CONTROLLED', 'HOSTILE'],
};

/** The 9 campaign entity list endpoints + sessions — rows are ~as-is from the repository layer (see roadmap 2.4 notes). */
export type EntityType =
    | 'characters'
    | 'npcs'
    | 'locations'
    | 'factions'
    | 'quests'
    | 'inventory'
    | 'artifacts'
    | 'bestiary'
    | 'timeline'
    | 'sessions';

export type EntityRow = Record<string, unknown>;

/** Entity families currently backed by a merge adapter on the API. */
export const MERGEABLE_ENTITY_TYPES = ['artifacts', 'npcs', 'factions', 'quests', 'inventory', 'bestiary', 'locations'] as const;
export type MergeableEntityType = typeof MERGEABLE_ENTITY_TYPES[number];

export function isMergeableEntityType(value: EntityType): value is MergeableEntityType {
    return MERGEABLE_ENTITY_TYPES.includes(value as MergeableEntityType);
}

/**
 * Envelope returned by every list endpoint (src/api/common/pagination.ts).
 * `total` counts every matching row, not the page, so the UI can show a real
 * range instead of inferring "is there more?" from items.length.
 */
export interface Page<T> {
    items: T[];
    total: number;
    limit: number;
    offset: number;
}

/** Types that have a detail view + /:id/events history — everything except timeline (permalink-only) and sessions (own shape). */
export type EventedEntityType = Exclude<EntityType, 'timeline' | 'sessions'>;

/** Row shape from src/commands/utils/eventsViewer.ts — same for npc/locations/factions/quests/inventory/artifacts/bestiary/characters. */
export interface HistoryEvent {
    id: number;
    description: string;
    event_type: string;
    session_id: string | null;
    /** Resolved server-side from `session_id`: the id is a UUID, the number is what the table calls that evening. */
    session_number?: number | null;
    timestamp: number | null;
    is_manual?: number;
    /**
     * The event's contribution to the entity's alignment, on a −10..+10 scale.
     * Present only on NPCs, characters and factions: they are the only three
     * history tables that weight alignment. `null` elsewhere.
     */
    moral_weight?: number | null;
    ethical_weight?: number | null;
    reputation_change_value?: number | null;
    /**
     * On a faction's timeline: a member's action for the faction. It lives in
     * that member's history and is corrected there, so it is read-only here.
     */
    source?: { entityType: 'npcs' | 'characters'; shortId: string | null; name: string } | null;
}

/** The fields of an event the editor can change. All optional: it is a patch. */
export interface EventMutation {
    description?: string;
    event_type?: string;
    moral_weight?: number;
    ethical_weight?: number;
    reputation_change_value?: number;
}

/** The families with create/update/delete from the web (src/api/campaigns/crud). */
export const CRUD_ENTITY_TYPES = [
    'npcs',
    'locations',
    'factions',
    'quests',
    'inventory',
    'artifacts',
    'bestiary',
    'timeline',
] as const;
export type CrudEntityType = typeof CRUD_ENTITY_TYPES[number];

export function isCrudEntityType(value: string): value is CrudEntityType {
    return (CRUD_ENTITY_TYPES as readonly string[]).includes(value);
}

/**
 * The families whose HISTORY can be corrected — wider than the ones whose record can be created
 * and deleted. A player character is born from a Discord user, so there is no create or delete for
 * it here; a line in the chronicle that says they did something they did not do is still theirs to
 * fix. Mirrors `EVENT_EDITABLE_TYPES` on the server.
 */
export const EVENT_EDITABLE_TYPES = [...CRUD_ENTITY_TYPES, 'characters'] as const;
export type EventEditableType = typeof EVENT_EDITABLE_TYPES[number];

export function isEventEditableType(value: string): value is EventEditableType {
    return (EVENT_EDITABLE_TYPES as readonly string[]).includes(value);
}

/** What the cascade deletion took away, beyond the entity row. */
export interface EntityDeleteReport {
    history_deleted: number;
    rag_fragments_deleted: number;
    rag_refs_stripped: number;
    affiliations_deleted: number;
    media_deleted: boolean;
}

export interface EntityDeleteResult {
    name: string;
    report: EntityDeleteReport;
}

/**
 * A fragment of long-term memory (RAG) that names the entity.
 *
 * `is_entity_snapshot` distinguishes the official card — regenerated by the
 * pipeline at every session — from session memories, which instead come from a
 * transcript and never come back once deleted.
 */
export interface EntityFragment {
    id: number;
    session_id: string | null;
    header: string;
    content: string;
    created_at: number | null;
    macro_location: string | null;
    micro_location: string | null;
    is_entity_snapshot: boolean;
}

/** A cross-reference to something the session produced, enough to render a link. */
export interface SessionRef {
    short_id: string | null;
    [key: string]: unknown;
}

export interface SessionSummary {
    session_id: string;
    start_time: number;
    session_number: number | null;
    title: string | null;
    /** Optional while the older archive API is still deployed. */
    chronicle_ready?: number;
    audio_degraded?: number;
    transcript_ready?: number;
    processing_phase?: string | null;
}

export interface SessionParticipant {
    userId: string;
    /**
     * The character they played **that evening**, which may no longer be the one
     * that player has: a chronicle links to who was there, not to who replaced
     * them. Null when no sheet answers to the name in the recording.
     */
    characterShortId: string | null;
    characterName: string | null;
    image?: EntityImage | null;
}

export interface SessionTranscriptItem {
    text: string;
    userId: string | null;
    characterName: string | null;
    timestamp: number | null;
    macroLocation: string | null;
    microLocation: string | null;
    /** What that stretch of the evening was called, when the places pass named it. */
    sceneTitle: string | null;
    filename: string | null;
    /** Seconds into the source fragment: the line's own slice of audio. */
    offsetStart: number | null;
    offsetEnd: number | null;
    /**
     * Why the audio under these words could not be vouched for, or null.
     *
     * A reason key, not a sentence: the reader's own language writes it. Every
     * line from the same fragment carries the same mark, because the doubt is
     * about the sound, not about one phrase in it.
     */
    hallucinationReason: string | null;
    /** A person listened and said the words are real. */
    verified: boolean;
}

/**
 * A fragment no engine could turn into words.
 *
 * It has no text and no offsets, but it keeps when it was spoken and by whom,
 * which is what lets the page put it back in the timeline where it belongs
 * instead of in a list of problems off to one side.
 */
export interface SessionLostFragment {
    filename: string;
    userId: string | null;
    characterName: string | null;
    timestamp: number | null;
    macroLocation: string | null;
    microLocation: string | null;
    reason: string | null;
    /** Discarded by a rule after the engine wrote words, rather than unreadable. */
    skipped?: boolean;
    /** What the engine wrote, for a discarded fragment. */
    engineText?: string | null;
    /** The mark raised on it: `skipped_sample` puts it among the lines to listen to. */
    hallucinationReason?: string | null;
}

export interface SessionTranscript {
    items: SessionTranscriptItem[];
    /** Holes in the evening: audio that is still there, words that are not. */
    lostFragments?: SessionLostFragment[];
    /** Fragments the archive does not have; null when it could not be asked. */
    unarchivedFragments?: number | null;
    /**
     * How many of those the bot still holds, and could therefore still archive.
     *
     * Zero, with fragments missing, means nothing is waiting to be rescued: the
     * disk was emptied and the mix is what those minutes have left.
     */
    recoverableFragments?: number;
    /** Of those, the ones the archive refused: only these need an administrator. */
    blockedFragments?: number;
    /**
     * Epoch ms the session master's first sample corresponds to.
     *
     * Turns a line's own timestamp into a position inside the mix, which is where
     * its words are still audible after the fragment itself is gone.
     */
    masterStartsAt?: number | null;
}

export interface SessionDetail extends EntityRow {
    session_id: string;
    start_time: number;
    session_number: number | null;
    title: string | null;
    campaign_name: string | null;
    brief: string | null;
    narrative: string | null;
    /** Generation metadata — tone, act count, token cost. The bot never shows this. */
    metadata: { title: string; tone: string; tokens: number; generatedAt: number; acts: number } | null;
    notes: Array<{ id: number; user_id: string; content: string; timestamp: number }>;
    npcsEncountered: Array<SessionRef & { name: string; role: string | null; status: string }>;
    quests: Array<SessionRef & { title: string; status: string }>;
    inventory: Array<SessionRef & {
        item_name: string;
        quantity: number;
        category?: InventoryCategory;
        is_artifact?: boolean;
        is_cursed?: boolean;
        image?: EntityImage | null;
    }>;
    bestiary: Array<SessionRef & { name: string; status: string }>;
    travels: Array<{ macro_location: string; micro_location: string; timestamp: number }>;
    /** Additive reader data. Optional while older API deployments are still live. */
    navigation?: {
        previous: SessionSummary | null;
        next: SessionSummary | null;
    };
    participants?: SessionParticipant[];
    media?: {
        audioAvailable: boolean;
        transcriptAvailable: boolean;
    };
    /** The extra chronicle facts also shown in the Discord publish and the recap
     *  email — optional while older API deployments are still live. */
    factionUpdates?: Array<SessionRef & { name: string; reputation_value: number | null; reputation_reason: string | null }>;
    characterGrowth?: Array<SessionRef & { name: string; event: string; type: string }>;
    partyAlignmentChange?: { moral_impact: number | null; ethical_impact: number | null; reason: string } | null;
    artifacts?: Array<SessionRef & { name: string; status: string | null; description: string | null }>;
    artifactEvents?: Array<SessionRef & { name: string; event: string; type: string }>;
    npcEvents?: Array<SessionRef & { name: string; event: string; type: string }>;
    worldEvents?: Array<{ event: string; type: string }>;
}

// --- Merge duplicates (artifacts + npcs + factions) ---

export interface DuplicateMember {
    short_id: string;
    name: string;
    is_manual: number;
    history_count: number;
    has_rag: boolean;
    description: string | null;
    score: number;
    reason: string;
}

export interface DuplicateCluster {
    id: string;
    members: DuplicateMember[];
    suggested_survivor: string;
}

export interface DuplicatesResult {
    clusters: DuplicateCluster[];
}

export interface MergeReport {
    merged_rows: Array<{ short_id: string; name: string }>;
    history_repointed: number;
    rag_fragments_deleted: number;
    rag_refs_rewritten: number;
    relations_repointed: number;
    short_id_regenerated: boolean;
    manual_propagated: boolean;
    media_moved: number;
    bio_auto_merged?: boolean;
    renamed?: { from: string; to: string };
}

export interface MergeResult {
    survivor_short_id: string;
    survivor_name: string;
    report: MergeReport;
}

export interface RecordFieldDiff {
    field: string;
    survivor_value: string | null;
    drop_short_id: string;
    drop_name: string;
    drop_value: string | null;
    verdict: 'kept' | 'discarded' | 'differs';
}

export interface MergeHistoryEvent {
    drop_short_id: string;
    drop_name: string;
    event_type: string;
    session_date: string | null;
    description_preview: string;
}

export interface RagFragment {
    drop_short_id: string;
    drop_name: string;
    fragment_id: number;
    header: string;
    version_count: number;
    action: 'deleted' | 'consolidated' | 'rewritten' | 'kept';
}

export interface MergeRelationImpact {
    drop_short_id: string;
    drop_name: string;
    relation_type: string;
    label: string;
    action: 'repointed' | 'deduplicated';
}

export interface RenamePreview {
    from: string;
    to: string;
    history_repointed: number;
    rag_headers_rewritten: number;
}

export interface MergePreview {
    survivor_short_id: string;
    survivor_name: string;
    final_name: string;
    rename?: RenamePreview;
    record: RecordFieldDiff[];
    events: MergeHistoryEvent[];
    relations: MergeRelationImpact[];
    rag: RagFragment[];
}

// --- Chat col Bardo ------------------------------------------------------

/** Why a send would not be possible, stated before trying. */
export interface AskEstimate {
    /** The user's provider and model (BYOK) the exchange will be spent on. */
    provider: string;
    model: string;
}

export interface AskMessage {
    id: number;
    role: 'user' | 'assistant';
    content: string;
    created_at: number;
    cost_usd: number | null;
    cost_eur: number | null;
    provider: string | null;
    model: string | null;
}

export interface AskConversation {
    id: number;
    title: string;
    shared: boolean;
    /** False when it is a conversation another member has shared. */
    owned: boolean;
    created_at: number;
    updated_at: number;
    message_count: number;
}

export interface AskConversationDetail extends AskConversation {
    messages: AskMessage[];
}

// --- Table, world and character sheet ------------------------------------

export interface CampaignMember {
    user_id: string;
    role: 'MASTER' | 'PLAYER';
    character_name: string | null;
    /** Discord nickname on this server, else the global name. Null when Discord could not be reached. */
    display_name: string | null;
    username: string | null;
    /** False for someone who has a character here but holds no seat yet. */
    enrolled: boolean;
    added_at: number | null;
    /** True even when all their characters are inactive, retired or dead. */
    has_characters?: boolean;
}

export interface CampaignMembership {
    enrolled: boolean;
    role: 'MASTER' | 'PLAYER' | null;
    recap_email: string | null;
}

export interface CampaignSettings {
    id: number;
    name: string;
    /** Whether this is the campaign the server is playing and recording into. */
    is_active: boolean;
    language: string | null;
    current_year: number | null;
    party_name: string | null;
    /** The region or city the party is travelling through. */
    current_macro_location: string | null;
    /** The building or room, inside the macro location. */
    current_micro_location: string | null;
    /** The year the calendar counts from, and the event that sits there. */
    origin_year: number | null;
    origin_event: string | null;
    /** People expected at this table, the one running it included. */
    expected_players: number | null;
    allow_auto_character_update: boolean;
    /** The house style for generated pictures. Null keeps the built-in one. */
    art_direction: string | null;
    /** The major arcanum on the campaign's card. Never null: an unchosen campaign shows the card it was dealt. */
    tarot_arcana: TarotArcanum;
    /** Which ground this card is printed on; null while the site chooses it. */
    card_ground: number | null;
    /** Where to fetch the cover thumbnail, or null when the card shows its sigil. */
    cover_url: string | null;
}

export interface CreateCampaignInput {
    name: string;
    language?: string;
    current_year?: number;
    party_name?: string;
    /** Where the party starts: the third of the three things `$listen` waits for. */
    current_macro_location?: string;
    current_micro_location?: string;
    /** The year the calendar counts from, and what happened then. The event carries the year. */
    origin_year?: number;
    origin_event?: string;
    /** People at this table, the one running it included. */
    expected_players?: number;
}

/** Somebody in a voice channel of the server right now, as the setup page sees them. */
export interface VoicePresence {
    user_id: string;
    display_name: string | null;
    channel_name: string;
    /** Whether the Bard could attribute their lines: no character, no recording. */
    has_character: boolean;
}

export interface VoiceTable {
    /** Whether the bot is itself in voice here — i.e. a session is under way. */
    bot_in_voice: boolean;
    present: VoicePresence[];
}

export interface CharacterSheet {
    /** The character. What the URL carries. */
    short_id: string | null;
    /** The row. */
    id: number;
    status: 'ACTIVE' | 'INACTIVE' | 'RETIRED' | 'DEAD';
    /** When they stopped being played. Null while they still are. */
    retired_at: number | null;
    /** The player behind it. */
    user_id: string;
    character_name: string | null;
    race: string | null;
    class: string | null;
    description: string | null;
    is_manual: boolean;
    description_is_manual: boolean;
}

/**
 * The fields of a sheet somebody can write.
 *
 * Named so the two save calls do not each spell out which of `CharacterSheet`'s
 * fields are the server's to decide: the id, the status and the owner are not
 * things a form sends.
 */
export type CharacterSheetPatch =
    Omit<CharacterSheet, 'short_id' | 'id' | 'status' | 'retired_at' | 'user_id' | 'is_manual'>;

/** Two links and no token: the web signs in with Discord and nothing else. */
export interface CampaignInvite {
    /** Where a new player fills in their sheet, which also seats them. */
    app_url: string;
    /** A way into the Discord server, or null when the bot may not mint one. */
    discord_invite_url: string | null;
}

export interface BioRegenEstimate {
    status: 'READY' | 'NO_HISTORY';
    will_invoke_ai: boolean;
    provider: string;
    model: string;
}

/**
 * What `POST /characters/:userId/bio` actually answers: a 202 with the job that will do the work.
 *
 * It used to be typed as a finished rewrite (`character`, `cost_usd`, …), which is the shape of
 * `BioRegenResultDto` — a different thing, and a live footgun: reading `result.character` compiles
 * and returns undefined.
 */
export interface BioRegenStart {
    job_id: string | null;
    invoked_ai: boolean;
}

// --- The table's AI settings (BYOK) ---

export type AiProvider = 'openai' | 'gemini' | 'anthropic' | 'ollama';

export type AiTier = 'quality' | 'fast';

export type SecretVerifyStatus =
    | 'OK'
    | 'AUTH_FAILED'
    | 'QUOTA_EXHAUSTED'
    | 'UNREACHABLE'
    | 'UNDECRYPTABLE'
    | 'BUCKET_INVALID';

export interface TierChoice {
    provider: AiProvider;
    model: string;
}

export type ReasoningEffort = 'low' | 'medium' | 'high' | 'max';

/** Providers whose thinking level a table may choose. See REASONING_CONFIGURABLE_PROVIDERS. */
export const REASONING_CONFIGURABLE_PROVIDERS: readonly AiProvider[] = ['ollama'];

export interface AiPhaseConfig {
    phase: string;
    provider: AiProvider;
    model: string;
    tier: AiTier | null;
    /** The thinking level in force, when the table chose one. */
    reasoning_effort: ReasoningEffort | null;
    temperature: number | null;
    context_tokens: number | null;
}

/**
 * State of a credential. It never contains the key: only whether there is one,
 * how it ends, and what the provider last said about it.
 */
export interface AiCredentialStatus {
    provider: AiProvider;
    secret_key: string;
    configured: boolean;
    hint: string | null;
    verify_status: SecretVerifyStatus | null;
    verify_error: string | null;
    last_verified_at: number | null;
    updated_at: number | null;
}

export interface ResourceIncident {
    id: string;
    resource: string;
    reason: string;
    detail: string | null;
    opened_at: number;
    acknowledged: boolean;
    repair_url: string;
}

export interface ResourceChange {
    id: string;
    resource: string;
    action: 'replace' | 'remove' | 'disable' | 'migrate';
    state: string;
    dependencies: number;
    /** Set when the sentence is the server's own; see `ServerDetailKey`. */
    error_key: ServerDetailKey | null;
    error: string | null;
    created_at: number;
}

export interface ResourceStatus {
    state: 'healthy' | 'maintenance' | 'degraded' | 'recovering';
    incidents: ResourceIncident[];
    changes: ResourceChange[];
    /** Finished in the last hour: an outcome to read, not a state to watch. */
    recent?: ResourceChange[];
}

export interface GuildAiSettings {
    guild_id: string;
    quality: TierChoice | null;
    fast: TierChoice | null;
    /** The model that draws entity portraits. Beside the two groups, not inside them. */
    image: TierChoice | null;
    /** Server default for campaigns that have not pinned a vector space yet. */
    embedding: TierChoice | null;
    embedding_options: TierChoice[];
    embedding_recommended_model: string | null;
    effective: AiPhaseConfig[];
    credentials: AiCredentialStatus[];
    ready: boolean;
    /** False when this table has no storage of its own: recording cannot start either. */
    can_store: boolean;
    /** Whether speech can become text at all. The other hard prerequisite. */
    can_transcribe: boolean;
    missing_providers: AiProvider[];
    /** Whether the viewer can change keys and models. Anyone can look. */
    can_manage: boolean;
}

// --- The table's own storage (BYOB) ---

export interface StorageProviderField {
    name: string;
    kind: 'text' | 'select';
    label: string;
    hint: string | null;
    placeholder: string | null;
    /** Present for a select: the only accepted values. */
    options: { value: string; label: string }[] | null;
    optional: boolean;
}

/**
 * A store a table can bring, with the fields it asks for.
 *
 * The form is drawn from this, the way the wake methods already are, so adding
 * a provider server-side needs nothing here.
 */
export interface StorageProvider {
    id: string;
    label: string;
    description: string;
    /** GB included free. Null when there is no free plan — never zero. */
    free_tier_gb: number | null;
    /** Whether a card is asked at signup. For most tables this is what decides. */
    card_at_signup: boolean;
    console_url: string;
    /** What this provider calls the key pair, and where it keeps it. S3 names help nobody. */
    credential_hint: { accessKeyId: string; secret: string };
    fields: StorageProviderField[];
}

/** What this table lets the janitor do on its own bucket. */
export interface JanitorSettings {
    enabled: boolean;
    /** GB the table says its plan includes. Declared, never measured. */
    quota_gb: number | null;
    /** Null means the instance default. Zero means «only the pressure pass». */
    raw_audio_retention_days: number | null;
    /** Who last switched deletion on or off, and when. */
    decided_by: string | null;
    decided_at: number | null;
}

/** A bucket this table used to write to, and what it is doing now. */
export interface StorageProfile {
    id: string;
    provider: string;
    provider_label: string | null;
    bucket: string;
    endpoint: string | null;
    /** `active` is written to, `fallback` is only read from, `detached` is neither. */
    status: 'active' | 'fallback' | 'detached';
    verify_status: string | null;
    created_at: number;
    updated_at: number;
    inventory?: StorageInventorySummary;
}

export interface StorageInventorySummary {
    state: 'missing' | 'queued' | 'running' | 'completed' | 'failed';
    indexed_at: number | null;
    objects: number;
    bytes: number;
    owned_objects: number;
    owned_bytes: number;
    exclusive_objects: number;
    exclusive_bytes: number;
    probable_duplicates: number;
    confirmed_duplicates: number;
    conflicts: number;
    unassigned_objects: number;
    categories: Record<string, { objects: number; bytes: number }>;
    error: string | null;
}

/** Everything but the secret half, which never leaves the server. */
/**
 * What this table has recorded and not yet filed on its bucket.
 *
 * `reason` is the server's own classifier kind, not a sentence, so this
 * dictionary writes it — and so `daily_cap`, which is a provider doing its job,
 * stays distinguishable from a key that stopped working.
 */
export interface ArchiveBacklog {
    waiting: number;
    blocked: number;
    reason: string | null;
    resumes_at: number | null;
}

export interface StorageSettings {
    managed_change_required?: boolean;
    active_profile_id?: string | null;
    provider: string | null;
    endpoint_fields: Record<string, string> | null;
    bucket: string | null;
    access_key_id: string | null;
    endpoint: string | null;
    secret_configured: boolean;
    secret_hint: string | null;
    verify_status: SecretVerifyStatus | null;
    verify_error: string | null;
    last_verified_at: number | null;
    janitor: JanitorSettings;
    usable: boolean;
    backlog?: ArchiveBacklog;
}

/**
 * Which of the server's own explanations a `detail` is, so the UI can translate it.
 *
 * Absent means the `detail` is somebody else's words — a provider's error, the
 * table's machine refusing — and is shown as it came. See `serverDetail` in the
 * dictionaries, and `ServerDetailKey` in the API DTOs.
 */
export type ServerDetailKey =
    | 'remoteNotConfigured'
    | 'remoteIncompatible'
    | 'remoteBadToken'
    | 'wakeNoMac'
    | 'shutdownRefused'
    | 'providerNoKey'
    | 'changeCandidateGone'
    | 'changeActiveMoved'
    | 'changeCandidateUndecryptable'
    | 'changeMetadataIncomplete'
    | 'changeVerificationTimedOut'
    | 'archiveRoundTripFailed'
    | 'archiveCandidateUndecryptable'
    | 'archiveDestinationOccupied'
    | 'archiveSourceUnreadable'
    | 'archiveSourceRemoved'
    | 'archiveProfilesMismatch';

export interface StorageTestResult {
    status: SecretVerifyStatus;
    detail: string | null;
    detail_key?: ServerDetailKey | null;
}

export interface StorageUsage {
    bytes: number;
    objects: number;
    /** Null when the table declared no quota to compare against. */
    percent_used: number | null;
    error: string | null;
}

export interface AiCredentialTestResult {
    provider: AiProvider;
    status: SecretVerifyStatus;
    detail: string | null;
    detail_key?: ServerDetailKey | null;
    model: string;
}

/**
 * One entry of a model select.
 *
 * The rates are numbers, not text spelled into `label`: the UI has to lay them
 * out and align them, which is what makes two models comparable at the moment
 * of the choice rather than afterwards on an invoice.
 *
 * A `null` rate means we do not know it — **never** that it is free. That is
 * what `runs_on_your_hardware` says.
 */
/** Our editorial note on a model, keyed so the UI can write it. See `modelLabel`. */
export type ModelLabelKey =
    | 'mostCapable'
    | 'mostCapableMostExpensive'
    | 'balanced'
    | 'lightAndFast'
    | 'cheap'
    | 'cheapest'
    | 'fastWideContext'
    | 'fastAndCheap'
    | 'goodOn12GbGpu'
    | 'lighter'
    | 'alternative'
    | 'newest'
    | 'previousStillGood'
    | 'mostFaithfulMostExpensive'
    | 'legacy';

export interface AiModelOption {
    id: string;
    /** A refreshed price list's own words. Untranslatable, shown as it came. */
    label: string | null;
    /** Our note on the model; the UI writes it in the viewer's language. */
    label_key?: ModelLabelKey | null;
    recommended: boolean;
    input_per_million: number | null;
    output_per_million: number | null;
    /** Transcription models only: they are billed per minute of audio. */
    per_minute_usd: number | null;
    /** Image models only: they are billed per generated picture. */
    per_image_usd: number | null;
    context_tokens: number | null;
    runs_on_your_hardware: boolean;
    /** Usage consumes a flat provider plan rather than a per-token balance. */
    included_in_subscription: boolean;
    /**
     * What the weights occupy on the table's machine, when it is that machine's
     * own list. Null everywhere else — a cloud model has no size here, and an
     * older companion app does not report one.
     */
    size_on_disk_mb: number | null;
}

export interface ProviderModels {
    provider: AiProvider;
    quality: AiModelOption[];
    fast: AiModelOption[];
    transcription: AiModelOption[];
    /** Models that draw entity portraits. Empty for a provider that has none. */
    image: AiModelOption[];
    /** When the catalogue was last rebuilt. Null while it is still the curated list. */
    refreshed_at: number | null;
    /**
     * Where this list came from: straight from the machine or account (`live`),
     * from the last time it answered (`cached`), from the price databases and
     * the curated list (`catalog`), or `unreachable` — an address is configured
     * and nothing answered at it. Only the two Ollama providers are ever
     * anything but `catalog`.
     */
    source: 'live' | 'cached' | 'catalog' | 'unreachable';
}

/** The Whisper models installed on the table's own PC. */
export interface RemoteWhisperModels {
    models: { id: string; size_on_disk_mb: number | null }[];
    current: string | null;
    /** Why the list is empty, when it is. A PC being off is not an error. */
    reason: 'NOT_CONFIGURED' | 'UNREACHABLE' | 'UNAUTHORIZED' | null;
}

/** What a phase would cost with a model that has not been chosen yet. */
export interface PhaseModelCost {
    phase: string;
    provider: AiProvider;
    model: string;
    audio_minutes: number;
    input_tokens: number;
    output_tokens: number;
    /** Null when the rate is unknown. Never zero for "we do not know". */
    cost_usd: number | null;
    cost_eur: number | null;
    pricing_source: 'builtin' | 'tenant_override' | 'free' | 'subscription' | 'unknown';
    /** True when the figure comes from this table's own past sessions. */
    calibrated: boolean;
    runs_on_your_hardware: boolean;
}

/** A campaign's transcription choice. The engine belongs to the guild. */
export interface CampaignTranscription {
    engine: TranscriptionEngine | null;
    reason: 'NOT_CONFIGURED' | 'NO_CLOUD_KEY' | null;
    effective_model: string | null;
    effective_provider: AiProvider | null;
    cloud_model: string | null;
    batch_model: string | null;
    remote_model: string | null;
    usd_per_minute: number | null;
}

// --- Documenti legali ---

export type LegalDocumentName = 'terms' | 'privacy' | 'adult';

export interface LegalDocumentStatus {
    document: LegalDocumentName;
    current_version: string;
    accepted_version: string | null;
    accepted_at: number | null;
    needs_acceptance: boolean;
}

export interface LegalStatus {
    documents: LegalDocumentStatus[];
    needs_acceptance: boolean;
}

// --- Costs ---

export type PricingSource = 'builtin' | 'tenant_override' | 'free' | 'subscription' | 'unknown';

export interface PhaseCostEstimate {
    phase: string;
    provider: string;
    model: string;
    input_tokens: number;
    output_tokens: number;
    /** Null for phases billed per minute of audio rather than per token. */
    input_per_million: number | null;
    output_per_million: number | null;
    /** Null when we do not know the rate. Not zero. */
    cost_usd: number | null;
    pricing_source: PricingSource;
    resource_intensive: boolean;
}

export interface SessionCostEstimate {
    audio_minutes: number;
    per_phase: PhaseCostEstimate[];
    total_usd: number | null;
    total_eur: number | null;
    pricing_complete: boolean;
    resource_intensive_phases: string[];
    calibrated: boolean;
}

export interface PricingOverride {
    model: string;
    input_per_million: number;
    output_per_million: number;
    cached_input_per_million?: number;
    /** Image models are billed per picture, which the two rates above cannot express. */
    per_image_usd?: number;
}

// --- Campaign embedding ---

export interface EmbeddingModelOption {
    model: string;
    provider: AiProvider;
    dimension: number;
    usd_per_million_tokens: number;
    recommended: boolean;
}

export interface CampaignEmbedding {
    model: string | null;
    confirmed: boolean;
    dimension: number | null;
    fragments: number;
    recommended_model: string | null;
    options: EmbeddingModelOption[];
    /** The last pass over this campaign's memory, running or finished. */
    reindex_job?: ReindexJob | null;
}

/**
 * A reindexing pass as a thing with a state.
 *
 * The page reads it on load, so a reload during a pass shows the count instead
 * of offering to start the same work a second time.
 */
export interface ReindexJob {
    job_id: string;
    status: 'queued' | 'running' | 'awaiting_review' | 'succeeded' | 'discarded' | 'cancelled' | 'failed' | 'expired';
    model: string;
    done: number;
    total: number;
    failed: number;
    error_message: string | null;
    attempts: number;
    next_attempt_at: number | null;
    created_at: number;
    finished_at: number | null;
}

export interface ReindexEstimate {
    fragments: number;
    current_model: string;
    target_model: string;
    estimated_usd: number | null;
}

export interface AiPhaseOverride {
    phase: string;
    provider: AiProvider;
    model: string;
    /** Null or absent: the pipeline's own level stands. Not «no thinking». */
    reasoning_effort?: ReasoningEffort | null;
    temperature?: number | null;
    context_tokens?: number | null;
}

// --- Trascrizione ---

export type TranscriptionEngine = 'remote' | 'cloud' | 'batch';

export interface WakeField {
    name: string;
    kind: 'text' | 'password' | 'number' | 'url';
    label: string;
    hint: string | null;
    required: boolean;
    placeholder: string | null;
    secret: boolean;
}

/** A wake method, with the fields it asks for. The UI draws the form from this. */
export interface WakeMethod {
    id: string;
    label: string;
    description: string;
    fields: WakeField[];
}

export interface WakeSettings {
    mac_address: string | null;
    method: string;
    options: Record<string, string | number | undefined>;
    /** Names of the secret fields already stored. Never the values. */
    configured_secrets: string[];
}

export interface TranscriptionSettings {
    engine: TranscriptionEngine | null;
    batch_paid_confirmed: boolean;
    remote: {
        url: string | null;
        /** Chosen among those installed on that PC. Null leaves the choice to the PC. */
        model: string | null;
        auth_token_configured: boolean;
        /** Separate from the auth token: switching a computer off is not reading from it. */
        shutdown_token_configured: boolean;
        shutdown_enabled: boolean;
        /** Where Ollama answers on that same machine. Null = same host, port 11434. */
        ollama_url: string | null;
        wake: WakeSettings;
    };
    cloud: { provider: AiProvider; model: string; concurrency: number };
    batch: { model: string };
    usable: boolean;
    reason: 'NOT_CONFIGURED' | 'NO_CLOUD_KEY' | null;
    cloud_usd_per_minute: number | null;
}

export interface TranscriptionPatch {
    engine?: TranscriptionEngine | null;
    batch_paid_confirmed?: boolean;
    remote_url?: string | null;
    /** Ollama on that same machine. Null clears it and goes back to guessing from remote_url. */
    ollama_url?: string | null;
    shutdown_enabled?: boolean;
    wake?: { mac_address?: string | null; method?: string; options?: Record<string, string | number | undefined> };
    cloud_provider?: AiProvider;
    cloud_model?: string;
    /** How many files this table transcribes in parallel on the cloud engine (1-10). */
    cloud_concurrency?: number;
    /** Gemini model for the batch engine. No provider field — batch is always Gemini. */
    batch_model?: string;
    /** Null clears the choice and leaves the model to the PC. */
    remote_model?: string | null;
}

export interface TranscriptionProbe {
    status: 'OK' | 'UNREACHABLE' | 'UNAUTHORIZED' | 'NOT_CONFIGURED';
    detail: string | null;
    detail_key?: ServerDetailKey | null;
}

/** A session still mid-pipeline — not the published recap (`SessionDetail`). */
export interface SessionProcessingStatus {
    phase: string | null;
    /** Why a stopped session stopped. A key, written out by this dictionary. */
    stoppedReason: 'blocked_gave_up' | 'failed' | null;
    automaticResume: {
        resource: 'storage' | 'gemini';
        reason: 'daily_limit' | 'rate_limit';
        resumesAt: number;
    } | null;
    recordingCounts: Record<string, number>;
    batch: {
        state: string;
        jobName: string;
        submittedAt: number;
        model: string;
        fileCount: number;
    } | null;
}

/**
 * What the table's machine says about itself.
 *
 * Every field is optional on purpose: the table owns that computer and may be
 * running an older build of the Whisper server. A missing figure is `null` —
 * «we do not know» — never a made-up default.
 */
export interface RemotePcHealth {
    gpu: boolean | null;
    accelerator: string | null;
    /** The Whisper model currently loaded on it. */
    model: string | null;
    cpu: string | null;
    cpu_cores: number | null;
    total_memory: string | null;
    free_memory: string | null;
    uptime_seconds: number | null;
    /**
     * The same facts as numbers, which is the only form that can answer
     * «does this model fit». All null on a companion app older than the
     * hardware probe: not knowing is a state, and it is not zero.
     */
    gpu_name: string | null;
    vram_total_mb: number | null;
    vram_free_mb: number | null;
    ram_total_mb: number | null;
    ram_free_mb: number | null;
    disk_free_mb: number | null;
    os: string | null;
    arch: string | null;
}

/**
 * The three things only that machine can answer: the companion app is up,
 * speech-to-text is usable, and Ollama is usable *there*.
 */
export interface RemotePcCapabilities {
    app: boolean;
    asr: boolean;
    ollama: boolean;
    /** Why Ollama did not answer, when it did not. */
    ollama_detail: string | null;
}

export interface RemotePcStatus {
    /**
     * UNREACHABLE is a home computer's normal state, not a fault. INCOMPATIBLE
     * is a machine answering an older contract: it is not used in a degraded
     * mode, because half-working and silent is the failure this replaced.
     */
    status: 'OK' | 'UNREACHABLE' | 'UNAUTHORIZED' | 'NOT_CONFIGURED' | 'INCOMPATIBLE';
    detail: string | null;
    detail_key?: ServerDetailKey | null;
    checked_at: number;
    health: RemotePcHealth | null;
    capabilities: RemotePcCapabilities;
}

/** The answer to «switch it on»: the request left, the machine has not arrived. */
export interface WakeAccepted {
    status: 'WAKING' | 'NOT_CONFIGURED' | 'FAILED';
    detail: string | null;
    detail_key?: ServerDetailKey | null;
    boot_timeout_ms: number;
}

/**
 * The answer to «switch it off».
 *
 * The refusals are statuses, not errors: each names a thing to configure or a
 * reason to wait, and they are five different remedies.
 */
export interface ShutdownResult {
    status: 'SCHEDULED' | 'DISABLED' | 'NO_TOKEN' | 'BUSY' | 'NOT_CONFIGURED' | 'UNREACHABLE' | 'UNAUTHORIZED';
    detail: string | null;
    detail_key?: ServerDetailKey | null;
    delay_seconds: number | null;
}

export interface CampaignAiSettings {
    campaign_id: number;
    guild_id: string;
    effective: AiPhaseConfig[];
    can_manage: boolean;
    ready: boolean;
    /** Per-phase overrides for THIS campaign. Models only: the keys belong to the server. */
    overrides: AiPhaseOverride[];
    /** The semi-agentic pipeline instead of the linear one. */
    agentic_summary: boolean;
    /** How the agentic flow calls its tools. Means nothing when `agentic_summary` is false. */
    tool_calling: ToolCallingMode;
    /** Whether the agentic flow caches the transcript once instead of resending it each turn. */
    explicit_cache: boolean;
    /** Whether this campaign can use it at all: Gemini on the agentic phases, agentic flow on. */
    explicit_cache_supported: boolean;
    /** Whether the system writes this campaign's waiting RAG cards on its own. */
    rag_sweep: boolean;
    /** Which of Gemini's two APIs this campaign speaks. */
    gemini_transport: GeminiTransport;
    /** What it pays for capacity. Means nothing until the transport is `interactions`. */
    service_tier: ServiceTier;
    /** Whether any phase runs on Gemini at all; both settings above are inert otherwise. */
    gemini_transport_supported: boolean;
}

/**
 * The two tool interfaces of the agentic flow.
 *
 * `json`: one inference turn per tool call, the interface every provider ships. `code`: the model
 * receives the tools as typed stubs and writes one script that orchestrates them.
 */
export type ToolCallingMode = 'json' | 'code';

/**
 * Which Gemini API a run speaks.
 *
 * `chats` is what everything was built on. `interactions` is where Google puts new
 * capability, and two things live only there: a paid capacity tier, and a forced tool
 * call that still carries a response schema.
 */
export type GeminiTransport = 'chats' | 'interactions';

/**
 * What a table pays for capacity, on the `interactions` transport.
 *
 * `flex` is half the standard rate for latency in minutes and best-effort availability;
 * `priority` is 1.8x for the lowest latency. The multipliers belong in the labels: this
 * is the table's own provider bill.
 */
export type ServiceTier = 'flex' | 'standard' | 'priority';

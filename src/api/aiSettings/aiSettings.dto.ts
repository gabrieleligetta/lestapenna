import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { MAX_REMOTE_CONTEXT_TOKENS, REASONING_EFFORTS, type AIProvider, type ReasoningEffort } from '../../config';
import type { AiPhase, AiTier, GeminiTransport, ServiceTier, ToolCallingMode } from '../../bard/ai/types';
import { TRANSCRIPTION_PROVIDERS } from '../../bard/ai/transcription';
import type { ModelLabelKey } from '../../bard/ai/modelCatalog';
import type { SecretVerifyStatus } from '../../db/repositories/TenantSecretsRepository';
import { AI_JOB_STATUSES } from '../campaigns/dto/aiJob.dto';
import type { AiJobStatus } from '../../db/repositories/AiJobRepository';

/**
 * DTOs for a table's AI settings.
 *
 * Non-negotiable rule: **no response type has a field that contains a key**.
 * Of a credential we may say that it exists, how it ends (`hint`) and whether
 * the provider rejected it; the value never leaves — there is no `GET` that
 * returns it, and writing happens only via `PUT`.
 */

/**
 * The text providers the full settings page offers.
 *
 * A provider no longer has to cover the whole pipeline on its own: transcription
 * and embedding have dedicated configuration and readiness checks. What matters
 * here is that it can run the text phases safely with a credential of this table.
 *
 * | provider | transcription | text | embedding |
 * |---|---|---|---|
 * | ~~`openai`~~ | yes | yes | yes |
 * | `gemini` | yes | yes | yes |
 * | `ollama` | no, but the table's PC does | yes | yes |
 * | ~~`anthropic`~~ | **no** | yes | **no** (it has none) |
 *
 * Ollama Cloud was once a provider of its own here, with its own key and its own
 * endpoint. It is gone: an Ollama node already forwards `:cloud` models to that
 * same plan, so the table's own node lists them beside its local ones and runs
 * them through the one address it already has. Measured on five sessions before
 * removing it — every call went out as provider `ollama` with a `:cloud` model,
 * across the agentic and the linear phases alike.
 *
 * Anthropic remains outside this list until it gets its own catalogue and
 * product decision.
 *
 * **OpenAI is outside it too, and unlike Anthropic not for lack of capability.**
 * It covers the whole pipeline; it is simply the dearer half of every choice a
 * table was being asked to make — 3-6x Gemini per minute of audio, and no Batch
 * API to halve it, because OpenAI keeps audio input on a model line (`gpt-audio`,
 * `gpt-realtime`) disjoint from the batchable one (`gpt-5.6`, `gpt-6-astra`).
 * Offering two providers where one is dearer at the phase that dominates a
 * session is not a choice, it is homework. Image generation is the exception
 * that was weighed and lost: there `gpt-image-1-mini` is the cheap one, but a key
 * is all-or-nothing, and transcription is the line item that decides a session.
 *
 * `ollama` stays because **it is not a key**: it is the table's own hardware,
 * and together with its PC for transcription it gives a complete flow at zero
 * cost. It is the free route, and removing it would remove the point of half
 * the project.
 *
 * The `AIProvider` type still contains all of them: a self-hoster can still
 * force them from `ai.config.json`, is assumed to know what they are doing, and
 * the readiness check will tell them it is not ready anyway.
 */
export const AI_PROVIDERS: AIProvider[] = ['gemini', 'ollama'];

/** Credentials that the guild vault and the web settings page accept. */
export const KEYED_PROVIDERS: AIProvider[] = ['gemini'];

/** Providers whose image endpoint is implemented by this app. */
// `ollama` is here as the name of a *machine*, not of an engine: the table's
// own computer answers text with Ollama and pictures with a ComfyUI its owner
// installed, both through the companion app's one door. Its models are asked
// for live — nothing in a catalogue can know what somebody put on their disk.
export const IMAGE_PROVIDERS: AIProvider[] = ['gemini', 'ollama'];

/** Providers with an embedding model wired into campaign indexing. */
export const EMBEDDING_PROVIDERS: AIProvider[] = ['gemini', 'ollama'];

export const AI_TIERS: AiTier[] = ['quality', 'fast'];

/**
 * The explanations the server itself writes, as keys rather than prose.
 *
 * Anything not in this union is somebody else's text — a provider's error, a
 * machine's refusal — and travels only as `detail`.
 */
export type ServerDetailKey =
    | 'remoteNotConfigured'
    | 'remoteIncompatible'
    | 'remoteBadToken'
    | 'wakeNoMac'
    | 'shutdownRefused'
    | 'providerNoKey'
    // What a credential change or an archive migration stopped on. A provider's
    // own refusal is not here: it arrives as prose and is shown as it came.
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

/** The subset a `resource_change` may carry, checked at the API boundary. */
export const CHANGE_ERROR_KEYS: readonly ServerDetailKey[] = [
    'changeCandidateGone', 'changeActiveMoved', 'changeCandidateUndecryptable',
    'changeMetadataIncomplete', 'changeVerificationTimedOut', 'archiveRoundTripFailed', 'archiveCandidateUndecryptable',
    'archiveDestinationOccupied', 'archiveSourceUnreadable', 'archiveSourceRemoved',
    'archiveProfilesMismatch',
];

export class TierChoiceDto {
    @ApiProperty({ enum: AI_PROVIDERS })
    provider!: AIProvider;

    @ApiProperty({ description: 'Model id as the provider names it.' })
    model!: string;
}

export class PhaseConfigDto {
    @ApiProperty() phase!: AiPhase;
    @ApiProperty({ enum: AI_PROVIDERS }) provider!: AIProvider;
    @ApiProperty() model!: string;
    @ApiProperty({ nullable: true, enum: AI_TIERS, description: 'Which of the two groups drives this phase, when one does.' })
    tier!: AiTier | null;
    @ApiProperty({
        nullable: true,
        enum: REASONING_EFFORTS,
        description: 'Thinking level in force for this phase, when the table chose one.',
    })
    reasoning_effort!: ReasoningEffort | null;
    @ApiProperty({ type: Number, nullable: true, description: 'Ollama sampling temperature selected for this phase.' })
    temperature!: number | null;
    @ApiProperty({ type: Number, nullable: true, description: 'Maximum context requested from the remote text model.' })
    context_tokens!: number | null;
}

export class CredentialStatusDto {
    @ApiProperty({ enum: KEYED_PROVIDERS }) provider!: AIProvider;

    @ApiProperty({ description: 'Vault key name, e.g. openai.apiKey.' })
    secret_key!: string;

    @ApiProperty({ description: 'Whether this table has stored a key for this provider.' })
    configured!: boolean;

    @ApiProperty({ nullable: true, description: 'Last 4 characters, to recognise which key it is. Never the key.' })
    hint!: string | null;

    @ApiProperty({ nullable: true, description: 'Outcome of the last real call or test.' })
    verify_status!: SecretVerifyStatus | null;

    @ApiProperty({ nullable: true }) verify_error!: string | null;
    @ApiProperty({ nullable: true }) last_verified_at!: number | null;
    @ApiProperty({ nullable: true }) updated_at!: number | null;
}

export class GuildAiSettingsDto {
    @ApiProperty({ description: 'Discord guild id these settings belong to.' })
    guild_id!: string;

    @ApiProperty({
        type: TierChoiceDto,
        nullable: true,
        description: 'Quality group: analyst and writer. Where the narrative quality of the summary is decided.',
    })
    quality!: TierChoiceDto | null;

    @ApiProperty({
        type: TierChoiceDto,
        nullable: true,
        description: 'Fast group: metadata, map, chat, narrative filter, reconciliation — and RAG.',
    })
    fast!: TierChoiceDto | null;

    /**
     * The model that draws entity portraits.
     *
     * It sits beside the two groups rather than inside them: it is not a text
     * model, it is never called by the session pipeline, and a table that never
     * asks for a picture never needs one. `null` means the instance default.
     */
    @ApiProperty({ type: TierChoiceDto, nullable: true })
    image!: TierChoiceDto | null;

    @ApiProperty({ type: TierChoiceDto, nullable: true, description: 'Default embedding for new campaigns.' })
    embedding!: TierChoiceDto | null;

    @ApiProperty({ type: [TierChoiceDto], description: 'Embedding models this server can choose.' })
    embedding_options!: TierChoiceDto[];
    @ApiProperty({ type: String, nullable: true, description: 'Instance recommendation among the embedding options.' })
    embedding_recommended_model!: string | null;

    @ApiProperty({ type: [PhaseConfigDto], description: 'What every phase resolves to right now, groups expanded.' })
    effective!: PhaseConfigDto[];

    @ApiProperty({ type: [CredentialStatusDto], description: 'One entry per provider that needs a key.' })
    credentials!: CredentialStatusDto[];

    @ApiProperty({ description: 'False when a phase has no usable credential: nothing AI can start.' })
    ready!: boolean;

    @ApiProperty({
        description: 'False when this table has no storage of its own: recording cannot start either.',
    })
    can_store!: boolean;

    @ApiProperty({
        description: 'Whether speech can become text at all. The other hard prerequisite, beside storage.',
    })
    can_transcribe!: boolean;

    @ApiProperty({ type: [String], enum: AI_PROVIDERS, description: 'Providers still missing a key.' })
    missing_providers!: AIProvider[];

    @ApiProperty({ description: 'Whether the caller may change keys and models. Everyone may look.' })
    can_manage!: boolean;
}

export class UpdateGuildAiSettingsDto {
    @ApiProperty({ type: TierChoiceDto, required: false, nullable: true, description: 'Null clears the choice and falls back to the instance defaults.' })
    quality?: TierChoiceDto | null;

    @ApiProperty({ type: TierChoiceDto, required: false, nullable: true })
    fast?: TierChoiceDto | null;

    @ApiProperty({ type: TierChoiceDto, required: false, nullable: true, description: 'The model that draws portraits. Null clears the choice.' })
    image?: TierChoiceDto | null;

    @ApiProperty({ type: TierChoiceDto, required: false, nullable: true, description: 'Default embedding for new campaigns.' })
    embedding?: TierChoiceDto | null;
}

export class PutCredentialDto {
    @ApiProperty({ description: 'The API key. Write-only: no endpoint ever returns it.' })
    api_key!: string;
}

export class CredentialTestResultDto {
    @ApiProperty({ enum: KEYED_PROVIDERS }) provider!: AIProvider;

    @ApiProperty({ enum: ['OK', 'AUTH_FAILED', 'QUOTA_EXHAUSTED', 'UNREACHABLE', 'UNDECRYPTABLE', 'BUCKET_INVALID'] })
    status!: SecretVerifyStatus;

    @ApiProperty({ nullable: true, description: 'Provider message, trimmed. Never contains the key.' })
    detail!: string | null;

    /**
     * Which of the server's own explanations this is, for the UI to translate.
     *
     * `detail` beside it is that same sentence in English: it is what a log or a
     * client with no dictionary shows. The key exists because the web app's
     * language is the *viewer's* (browser/localStorage), not the guild's, so the
     * server cannot pick the wording — it can only say which explanation applies.
     * Null when `detail` is a provider's or a machine's own words, which nobody
     * can translate.
     */
    @ApiProperty({
        nullable: true,
        enum: ['remoteNotConfigured', 'remoteIncompatible', 'remoteBadToken',
            'wakeNoMac', 'shutdownRefused', 'providerNoKey'],
    })
    detail_key?: ServerDetailKey | null;

    @ApiProperty({ description: 'Model the probe used.' })
    model!: string;
}

/**
 * One entry of a model select.
 *
 * The rates travel as **numbers, not spelled into the label**: they used to be
 * concatenated into the help note, so the UI could only echo them back as they
 * came. Separate fields let it lay them out and align them, which is what makes
 * two models comparable at the moment of the choice rather than afterwards on
 * an invoice.
 *
 * `null` in a rate means we do not know it. It never means free — that is what
 * `runs_on_your_hardware` says.
 */
export class ModelOptionDto {
    @ApiProperty() id!: string;

    /**
     * Our own note on the model, as a key for the UI to write.
     *
     * Same reason as `detail_key`: the web app's language is the viewer's, so
     * the server names the note instead of wording it. `label` beside it is a
     * refreshed price list's own text, which nobody can translate.
     */
    @ApiProperty({ nullable: true, description: 'Editorial note, keyed. The UI writes it.' })
    label_key?: ModelLabelKey | null;

    @ApiProperty({ nullable: true, description: 'Shown next to the name to help choose.' })
    label!: string | null;
    @ApiProperty({ description: 'True for the models we suggest for this group.' })
    recommended!: boolean;

    @ApiProperty({ nullable: true, description: 'USD per million input tokens. Null when unknown — not zero.' })
    input_per_million!: number | null;
    @ApiProperty({ nullable: true, description: 'USD per million output tokens.' })
    output_per_million!: number | null;
    @ApiProperty({ nullable: true, description: 'USD per minute of audio. Transcription models only.' })
    per_minute_usd!: number | null;
    @ApiProperty({ nullable: true, description: 'USD per generated picture. Image models only.' })
    per_image_usd!: number | null;
    @ApiProperty({ nullable: true, description: 'Context window, in tokens.' })
    context_tokens!: number | null;
    @ApiProperty({ description: 'Runs on the table\'s own hardware: no money, but time and electricity.' })
    runs_on_your_hardware!: boolean;

    @ApiProperty({
        nullable: true,
        description:
            "What the weights occupy on the table's own machine. Only set for a list read "
            + 'live off that machine; null means unknown, never 0.',
    })
    size_on_disk_mb!: number | null;
    @ApiProperty({ description: 'Usage is included in a flat provider plan rather than billed per token.' })
    included_in_subscription!: boolean;
}

export class ProviderModelsDto {
    @ApiProperty({ enum: AI_PROVIDERS }) provider!: AIProvider;
    @ApiProperty({ type: [ModelOptionDto] }) quality!: ModelOptionDto[];
    @ApiProperty({ type: [ModelOptionDto] }) fast!: ModelOptionDto[];
    @ApiProperty({ type: [ModelOptionDto], description: 'Cloud models that turn audio into text.' })
    transcription!: ModelOptionDto[];
    @ApiProperty({ type: [ModelOptionDto], description: 'Models that draw entity portraits.' })
    image!: ModelOptionDto[];

    @ApiProperty({
        nullable: true,
        description: 'When the catalogue was last rebuilt. Null while it is still the curated list.',
    })
    refreshed_at!: number | null;

    /**
     * Where this list came from — `live` straight from the machine or account,
     * `cached` from the last time it answered, `catalog` from the price
     * databases or the curated starting list.
     *
     * `unreachable` is the state a table can act on: an address is configured
     * and nothing answered at it, so what is on offer is a guess and the
     * machine is probably off. Only the two Ollama providers are ever anything
     * but `catalog` — a curated fallback and a real read look identical in a
     * select, so a table whose node never answered had no way to know which of
     * the two it was looking at.
     */
    @ApiProperty({ enum: ['live', 'cached', 'catalog', 'unreachable'] })
    source!: 'live' | 'cached' | 'catalog' | 'unreachable';
}

/**
 * The Whisper models installed on the table's own PC.
 *
 * `reason` rather than an error status: a home PC being off is its normal
 * state, not a failure of the settings page. The page has to be able to say
 * «switch it on to choose a model» instead of showing a red box.
 */
export class RemoteWhisperModelDto {
    @ApiProperty() id!: string;
    @ApiProperty({
        nullable: true,
        description:
            'What it occupies on that disk. Null for a model whose weights are not a '
            + 'local directory — Canary downloads into the Hugging Face cache on first use.',
    })
    size_on_disk_mb!: number | null;
}

export class RemoteWhisperModelsDto {
    @ApiProperty({ type: [RemoteWhisperModelDto], description: 'Models installed on that PC.' })
    models!: RemoteWhisperModelDto[];

    @ApiProperty({ nullable: true, description: 'The one loaded right now.' })
    current!: string | null;

    @ApiProperty({
        nullable: true,
        enum: ['NOT_CONFIGURED', 'UNREACHABLE', 'UNAUTHORIZED'],
        description: 'Why the list is empty, when it is. Null when the PC answered.',
    })
    reason!: string | null;
}

export class WakeFieldDto {
    @ApiProperty() name!: string;
    @ApiProperty({ enum: ['text', 'password', 'number', 'url'] }) kind!: string;
    @ApiProperty() label!: string;
    @ApiProperty({ nullable: true }) hint!: string | null;
    @ApiProperty() required!: boolean;
    @ApiProperty({ nullable: true }) placeholder!: string | null;
    @ApiProperty({ description: 'Secrets go to the vault and never come back out.' })
    secret!: boolean;
}

/**
 * A wake method, with the fields it asks for.
 *
 * The UI draws the form from this and knows no router: adding a method means
 * adding one server-side file, without touching frontend or translations.
 */
export class WakeMethodDto {
    @ApiProperty() id!: string;
    @ApiProperty() label!: string;
    @ApiProperty() description!: string;
    @ApiProperty({ type: [WakeFieldDto] }) fields!: WakeFieldDto[];
}

export class WakeSettingsDto {
    @ApiProperty({ nullable: true, description: 'MAC of the PC. Without it there is nothing to wake.' })
    mac_address!: string | null;

    @ApiProperty({ description: 'Id of the wake method in use.' })
    method!: string;

    @ApiProperty({ type: Object, description: 'Values of the non-secret fields that method declares.' })
    options!: Record<string, string | number | undefined>;

    @ApiProperty({ type: [String], description: 'Names of the secret fields already stored. Never the values.' })
    configured_secrets!: string[];
}

export class WakeSettingsPatchDto {
    @ApiProperty({ required: false, nullable: true }) mac_address?: string | null;
    @ApiProperty({ required: false }) method?: string;
    @ApiProperty({ required: false, type: Object }) options?: Record<string, string | number | undefined>;
}

export class RemoteTranscriptionDto {
    @ApiProperty({ nullable: true, description: 'Base URL of the table\'s own machine running lesta-penna-ai-server.' })
    url!: string | null;

    @ApiProperty({
        nullable: true,
        description: 'Chosen model among those installed on it. Null leaves the choice to the PC.',
    })
    model!: string | null;

    @ApiProperty({ description: 'Whether an auth token is stored for it. Never the token.' })
    auth_token_configured!: boolean;

    @ApiProperty({
        description: 'Whether a shutdown token is stored. Separate from the auth token on '
            + 'purpose: switching a computer off is not the same permission as reading from it.',
    })
    shutdown_token_configured!: boolean;

    @ApiProperty({ description: 'Ask the machine to shut down when a session ends. Opt-in: it is someone\'s home PC.' })
    shutdown_enabled!: boolean;


    @ApiProperty({ type: WakeSettingsDto }) wake!: WakeSettingsDto;
}

export class CloudTranscriptionDto {
    @ApiProperty({ enum: TRANSCRIPTION_PROVIDERS }) provider!: AIProvider;
    @ApiProperty() model!: string;

    @ApiProperty({
        description: 'How many files this table transcribes in parallel on the cloud engine. '
            + 'Bounded by the table\'s own BYOK key, not a shared budget.',
    })
    concurrency!: number;
}

export class BatchTranscriptionDto {
    @ApiProperty({ description: 'Gemini only — the only provider with a Batch API this project wires up.' })
    model!: string;
}

export class TranscriptionSettingsDto {
    @ApiProperty({
        nullable: true,
        enum: ['remote', 'cloud', 'batch'],
        description: 'Own machine, a synchronous cloud model, or one Gemini Batch API job for the '
            + 'whole session. The batch route may repair a bounded minority of missing responses '
            + 'with Gemini direct and, only when already online, the configured remote PC.',
    })
    engine!: 'remote' | 'cloud' | 'batch' | null;

    @ApiProperty({ description: 'The guild confirmed paid Gemini Batch access. Existing Batch configurations remain enabled.' })
    batch_paid_confirmed!: boolean;

    @ApiProperty({ type: RemoteTranscriptionDto }) remote!: RemoteTranscriptionDto;
    @ApiProperty({ type: CloudTranscriptionDto }) cloud!: CloudTranscriptionDto;
    @ApiProperty({ type: BatchTranscriptionDto }) batch!: BatchTranscriptionDto;

    @ApiProperty({ description: 'Whether the table can actually transcribe right now.' })
    usable!: boolean;

    @ApiProperty({ nullable: true, description: 'Why not, when it cannot.' })
    reason!: 'NOT_CONFIGURED' | 'NO_CLOUD_KEY' | null;

    @ApiProperty({ nullable: true, description: 'USD per minute of audio on the chosen cloud model. Null on own hardware, or unknown model.' })
    cloud_usd_per_minute!: number | null;
}

export class UpdateTranscriptionDto {
    @ApiProperty({ required: false, nullable: true, enum: ['remote', 'cloud', 'batch'] })
    engine?: 'remote' | 'cloud' | 'batch' | null;

    @ApiProperty({ required: false, description: 'Guild admin confirms that the Gemini project has paid Batch access.' })
    batch_paid_confirmed?: boolean;

    @ApiProperty({ required: false, nullable: true }) remote_url?: string | null;

    @ApiProperty({
        required: false,
        nullable: true,
        description: 'One of the models installed on that PC. Null leaves the choice to the PC.',
    })
    remote_model?: string | null;

    @ApiProperty({ required: false }) shutdown_enabled?: boolean;
    @ApiProperty({ required: false, type: WakeSettingsPatchDto }) wake?: WakeSettingsPatchDto;
    @ApiProperty({ required: false, enum: TRANSCRIPTION_PROVIDERS }) cloud_provider?: AIProvider;
    @ApiProperty({ required: false }) cloud_model?: string;
    @ApiProperty({ required: false }) cloud_concurrency?: number;
    @ApiProperty({ required: false, description: 'Gemini model for the batch engine. No provider field — batch is always Gemini.' })
    batch_model?: string;
}

/**
 * A campaign's transcription choice.
 *
 * The engine is read-only here: picking between one's own PC and the cloud is
 * picking who pays, and that belongs to the guild. What a campaign moves is the
 * model.
 */
export class CampaignTranscriptionDto {
    @ApiProperty({ nullable: true, enum: ['remote', 'cloud', 'batch'], description: 'Decided by the guild.' })
    engine!: 'remote' | 'cloud' | 'batch' | null;

    @ApiProperty({ nullable: true, description: 'Why the table cannot transcribe, when it cannot.' })
    reason!: 'NOT_CONFIGURED' | 'NO_CLOUD_KEY' | null;

    @ApiProperty({ nullable: true, description: 'The model this campaign will really use.' })
    effective_model!: string | null;

    @ApiProperty({ nullable: true, enum: TRANSCRIPTION_PROVIDERS, description: 'Only on the cloud/batch engines.' })
    effective_provider!: AIProvider | null;

    @ApiProperty({ nullable: true, description: 'Cloud model chosen by this campaign. Null means it follows the guild.' })
    cloud_model!: string | null;

    @ApiProperty({ nullable: true, description: 'Batch model chosen by this campaign. Null means it follows the guild.' })
    batch_model!: string | null;

    @ApiProperty({ nullable: true, description: 'PC model chosen by this campaign. Null means it follows the guild.' })
    remote_model!: string | null;

    @ApiProperty({ nullable: true, description: 'USD per minute of audio. Null on own hardware, or unknown model.' })
    usd_per_minute!: number | null;
}

/**
 * What one phase would cost with a candidate model.
 *
 * `cost_usd` is `null` when the rate is unknown, and that is **not zero**: a
 * model released last week, or an id typed by hand, has a price we cannot state
 * — showing €0 would tell someone they are spending nothing while they spend.
 */
export class PhaseModelCostDto {
    @ApiProperty() phase!: AiPhase;
    @ApiProperty({ enum: AI_PROVIDERS }) provider!: AIProvider;
    @ApiProperty() model!: string;

    @ApiProperty({ description: 'Minutes of audio the estimate assumes.' })
    audio_minutes!: number;

    @ApiProperty() input_tokens!: number;
    @ApiProperty() output_tokens!: number;

    @ApiProperty({ nullable: true, description: 'Null when the rate is unknown. Never zero for "we do not know".' })
    cost_usd!: number | null;

    @ApiProperty({ nullable: true }) cost_eur!: number | null;

    @ApiProperty({ enum: ['builtin', 'tenant_override', 'free', 'subscription', 'unknown'] })
    pricing_source!: string;

    @ApiProperty({ description: 'True when the figure comes from this table\'s own past sessions.' })
    calibrated!: boolean;

    @ApiProperty({ description: 'Costs time and electricity rather than money.' })
    runs_on_your_hardware!: boolean;
}

export class UpdateCampaignTranscriptionDto {
    @ApiProperty({ required: false, nullable: true, description: 'Null clears the override and follows the guild.' })
    cloud_model?: string | null;

    @ApiProperty({ required: false, nullable: true, description: 'Null clears the override and follows the guild.' })
    batch_model?: string | null;

    @ApiProperty({ required: false, nullable: true })
    remote_model?: string | null;
}

export class PutWakeSecretDto {
    @ApiProperty({ description: 'Value of a secret field declared by the wake method. Write-only.' })
    value!: string;
}

export class TranscriptionProbeDto {
    @ApiProperty({ enum: ['OK', 'UNREACHABLE', 'UNAUTHORIZED', 'NOT_CONFIGURED', 'INCOMPATIBLE'] })
    status!: 'OK' | 'UNREACHABLE' | 'UNAUTHORIZED' | 'NOT_CONFIGURED' | 'INCOMPATIBLE';

    @ApiProperty({ nullable: true }) detail!: string | null;

    @ApiProperty({
        nullable: true,
        enum: ['remoteNotConfigured', 'remoteIncompatible', 'remoteBadToken',
            'wakeNoMac', 'shutdownRefused', 'providerNoKey'],
        description: 'Which of the server\'s explanations this is, for the UI to translate. See SecretVerifyResultDto.',
    })
    detail_key?: ServerDetailKey | null;
}

/**
 * What the table's machine says about itself.
 *
 * The probe already called `/health` and threw the body away. That body carries
 * the GPU, the loaded model and the uptime — the difference between «on» and
 * «on, with the right model, since this afternoon», which is what somebody
 * checking before a session actually wants to know.
 */
export class RemotePcHealthDto {
    @ApiProperty({ nullable: true }) gpu!: boolean | null;
    @ApiProperty({ nullable: true }) accelerator!: string | null;
    @ApiProperty({ nullable: true, description: 'The Whisper model currently loaded on it.' })
    model!: string | null;
    @ApiProperty({ nullable: true }) cpu!: string | null;
    @ApiProperty({ nullable: true }) cpu_cores!: number | null;
    @ApiProperty({ nullable: true }) total_memory!: string | null;
    @ApiProperty({ nullable: true }) free_memory!: string | null;
    @ApiProperty({ nullable: true }) uptime_seconds!: number | null;

    // The numbers, as opposed to the strings above. A machine can only be told
    // «this model does not fit» by something arithmetic, and `"32GB"` is not.
    // Null throughout on a companion app that predates the probe: not knowing
    // is a state the page renders, and it is not the same as zero.
    @ApiProperty({ nullable: true, description: 'The card, verbatim from nvidia-smi.' })
    gpu_name!: string | null;
    @ApiProperty({ nullable: true }) vram_total_mb!: number | null;
    @ApiProperty({ nullable: true, description: 'Free right now — a desktop session takes some.' })
    vram_free_mb!: number | null;
    @ApiProperty({ nullable: true }) ram_total_mb!: number | null;
    @ApiProperty({ nullable: true }) ram_free_mb!: number | null;
    @ApiProperty({ nullable: true }) disk_free_mb!: number | null;
    @ApiProperty({ nullable: true, description: 'linux, win32, darwin…' })
    os!: string | null;
    @ApiProperty({ nullable: true }) arch!: string | null;
}

/**
 * The three things a table cannot find out from outside its own machine: that
 * the companion app is up, that speech-to-text is usable, and that Ollama is
 * usable *there*.
 *
 * The last one is why this exists. Lestapenna used to infer Ollama's address
 * from the transcription settings and reach for it on its own — which broke
 * silently, and offered a curated list of models the machine did not have. Now
 * the machine says, because it is the only one that can.
 */
export class RemotePcCapabilitiesDto {
    @ApiProperty() app!: boolean;
    @ApiProperty({ description: 'Speech-to-text usable: at least one model installed.' })
    asr!: boolean;
    @ApiProperty({ description: 'Ollama answered on that machine, through this same address.' })
    ollama!: boolean;
    @ApiProperty({ nullable: true, description: 'Why Ollama did not answer, when it did not.' })
    ollama_detail!: string | null;
    @ApiProperty({
        description: 'An image runtime answered on that machine, through this same address. '
            + 'False on every companion app older than the image door, which is the right '
            + 'reading: it cannot draw.',
    })
    image!: boolean;
}

export class RemotePcStatusDto {
    @ApiProperty({
        enum: ['OK', 'UNREACHABLE', 'UNAUTHORIZED', 'NOT_CONFIGURED', 'INCOMPATIBLE'],
        description: 'UNREACHABLE is the normal state of a home computer, not a fault. '
            + 'INCOMPATIBLE is a machine answering an older contract than this one: it is not '
            + 'used in a degraded mode, because a silent half-working machine is what this whole '
            + 'contract exists to stop.',
    })
    status!: 'OK' | 'UNREACHABLE' | 'UNAUTHORIZED' | 'NOT_CONFIGURED' | 'INCOMPATIBLE';

    @ApiProperty({ nullable: true }) detail!: string | null;

    @ApiProperty({
        nullable: true,
        enum: ['remoteNotConfigured', 'remoteIncompatible', 'remoteBadToken',
            'wakeNoMac', 'shutdownRefused', 'providerNoKey'],
        description: 'Which of the server\'s explanations this is, for the UI to translate. See SecretVerifyResultDto.',
    })
    detail_key?: ServerDetailKey | null;

    @ApiProperty({ description: 'When the server asked, in epoch milliseconds.' })
    checked_at!: number;

    @ApiProperty({ type: RemotePcHealthDto, nullable: true })
    health!: RemotePcHealthDto | null;

    @ApiProperty({ type: RemotePcCapabilitiesDto })
    capabilities!: RemotePcCapabilitiesDto;
}

/** The answer to «switch it on»: the request left, the machine has not arrived yet. */
export class WakeAcceptedDto {
    @ApiProperty({ enum: ['WAKING', 'NOT_CONFIGURED', 'FAILED'] })
    status!: 'WAKING' | 'NOT_CONFIGURED' | 'FAILED';

    @ApiProperty({ nullable: true }) detail!: string | null;

    @ApiProperty({
        nullable: true,
        enum: ['remoteNotConfigured', 'remoteIncompatible', 'remoteBadToken',
            'wakeNoMac', 'shutdownRefused', 'providerNoKey'],
        description: 'Which of the server\'s explanations this is, for the UI to translate. See SecretVerifyResultDto.',
    })
    detail_key?: ServerDetailKey | null;

    @ApiProperty({ description: 'How long the machine is allowed to take, in milliseconds.' })
    boot_timeout_ms!: number;
}

/**
 * The answer to «switch it off».
 *
 * The refusals are not errors: each names a thing to configure, or a reason to
 * wait. Shutting a machine down while it is still transcribing would throw the
 * session away, so that one is a refusal too.
 */
export class ShutdownResultDto {
    @ApiProperty({
        enum: ['SCHEDULED', 'DISABLED', 'NO_TOKEN', 'BUSY', 'NOT_CONFIGURED', 'UNREACHABLE', 'UNAUTHORIZED'],
    })
    status!: 'SCHEDULED' | 'DISABLED' | 'NO_TOKEN' | 'BUSY' | 'NOT_CONFIGURED' | 'UNREACHABLE' | 'UNAUTHORIZED';

    @ApiProperty({ nullable: true }) detail!: string | null;

    @ApiProperty({
        nullable: true,
        enum: ['remoteNotConfigured', 'remoteIncompatible', 'remoteBadToken',
            'wakeNoMac', 'shutdownRefused', 'providerNoKey'],
        description: 'Which of the server\'s explanations this is, for the UI to translate. See SecretVerifyResultDto.',
    })
    detail_key?: ServerDetailKey | null;

    @ApiProperty({ nullable: true, description: 'Seconds before it switches off. Null when it will not.' })
    delay_seconds!: number | null;
}

export class PhaseOverrideDto {
    @ApiProperty({ description: 'Phase to override, e.g. summary.' })
    phase!: AiPhase;

    @ApiProperty({ enum: AI_PROVIDERS }) provider!: AIProvider;
    @ApiProperty() model!: string;

    /**
     * How hard this phase's model is asked to think.
     *
     * Only for the providers whose level a table may set — the local ones, where
     * the level is paid in minutes of the table's own hardware. Null leaves the
     * call site's own choice in place, which is what every phase did before this
     * was configurable; it is not «no thinking».
     */
    @ApiPropertyOptional({
        enum: REASONING_EFFORTS,
        nullable: true,
        description: 'Thinking level, for providers that take one. Null: the pipeline decides.',
    })
    reasoning_effort?: ReasoningEffort | null;

    @ApiPropertyOptional({ type: Number, nullable: true, minimum: 0, maximum: 2 })
    temperature?: number | null;

    @ApiPropertyOptional({ type: Number, nullable: true, minimum: 512, maximum: MAX_REMOTE_CONTEXT_TOKENS })
    context_tokens?: number | null;
}

export class UpdateCampaignPhasesDto {
    @ApiProperty({
        type: [PhaseOverrideDto],
        description: 'Full set of per-phase overrides for this campaign. An empty array clears them all.',
    })
    overrides!: PhaseOverrideDto[];
}

export class CampaignAiSettingsDto {
    @ApiProperty() campaign_id!: number;
    @ApiProperty() guild_id!: string;

    @ApiProperty({ type: [PhaseConfigDto], description: 'Read-only view of what this campaign actually uses.' })
    effective!: PhaseConfigDto[];

    @ApiProperty({ description: 'Whether the viewer can change the server keys and models.' })
    can_manage!: boolean;

    @ApiProperty({ description: 'False when a phase has no usable credential.' })
    ready!: boolean;

    @ApiProperty({
        type: [PhaseOverrideDto],
        description: 'Per-phase overrides set on this campaign. Models only: keys stay with the server.',
    })
    overrides!: PhaseOverrideDto[];

    @ApiProperty({
        description: 'Whether this campaign uses the semi-agentic summary pipeline instead of the linear one.',
    })
    agentic_summary!: boolean;

    @ApiProperty({
        enum: ['json', 'code'],
        description: 'How the agentic flow calls its tools: turn-by-turn JSON, or one generated script.',
    })
    tool_calling!: ToolCallingMode;

    @ApiProperty({
        description: 'Whether the agentic flow uploads the session transcript once as a Gemini explicit cache instead of resending it each turn.',
    })
    explicit_cache!: boolean;

    @ApiProperty({
        description: 'Whether this campaign can actually use the explicit cache: only Gemini models before 4 offer it, only on the chats transport, and only the agentic flow resends anything worth caching.',
    })
    explicit_cache_supported!: boolean;

    @ApiProperty({
        description: 'Whether the system writes this campaign\'s waiting RAG cards on its own. It never asks a model to write prose, so what it spends is one embedding per waiting entity, on this table\'s provider account.',
    })
    rag_sweep!: boolean;

    @ApiProperty({
        enum: ['chats', 'interactions'],
        description: 'Which of Gemini\'s two APIs this campaign speaks.',
    })
    gemini_transport!: GeminiTransport;

    @ApiProperty({
        enum: ['flex', 'standard', 'priority'],
        description: 'Paid capacity tier, on the interactions transport. Flex is half the standard'
            + ' rate for best-effort latency; priority is 1.8x for the lowest.',
    })
    service_tier!: ServiceTier;

    @ApiProperty({
        description: 'Whether any phase of this campaign runs on Gemini at all. False makes both'
            + ' of the settings above inert, and the page says so rather than offering a dead switch.',
    })
    gemini_transport_supported!: boolean;
}

export class EmbeddingModelOptionDto {
    @ApiProperty() model!: string;
    @ApiProperty({ enum: EMBEDDING_PROVIDERS }) provider!: AIProvider;
    @ApiProperty({ description: 'Vector length. Two different ones cannot be compared.' })
    dimension!: number;
    @ApiProperty({ description: 'USD per million tokens. Zero on the table\'s own hardware.' })
    usd_per_million_tokens!: number;
    @ApiProperty({ description: 'Whether this is the server default for a new campaign.' })
    recommended!: boolean;
}

/**
 * A reindexing pass, as something with a state rather than a request that hangs.
 *
 * It is what the page reads on load: without it, a reload during a pass could
 * only see the pin — which is written before the work — and would offer to start
 * the same pass a second time.
 */
export class ReindexJobDto {
    @ApiProperty() job_id!: string;
    @ApiProperty({ enum: AI_JOB_STATUSES }) status!: AiJobStatus;
    @ApiProperty() model!: string;
    @ApiProperty({ description: 'Fragments rewritten so far.' }) done!: number;
    @ApiProperty({ description: 'Fragments this pass set out to rewrite.' }) total!: number;
    @ApiProperty({ description: 'Fragments left on the old model: invisible to search, not lost.' })
    failed!: number;
    @ApiProperty({ nullable: true }) error_message!: string | null;
    @ApiProperty({ description: 'How many times the provider could not be reached.' }) attempts!: number;
    @ApiProperty({ type: Number, nullable: true, description: 'When it is due again, while it waits.' })
    next_attempt_at!: number | null;
    @ApiProperty() created_at!: number;
    @ApiProperty({ type: Number, nullable: true }) finished_at!: number | null;
}

export class CampaignEmbeddingDto {
    @ApiProperty({ type: String, nullable: true, description: 'Model this campaign indexed with. Null before the first ingestion.' })
    model!: string | null;
    @ApiProperty({ description: 'Whether a person explicitly confirmed this campaign choice.' })
    confirmed!: boolean;

    @ApiProperty({ type: Number, nullable: true }) dimension!: number | null;
    @ApiProperty({ description: 'How many fragments are indexed right now.' })
    fragments!: number;
    @ApiProperty({ type: String, nullable: true, description: 'Server default proposed to an unpinned campaign.' })
    recommended_model!: string | null;

    @ApiProperty({ type: [EmbeddingModelOptionDto], description: 'What this table could switch to, given its keys and hardware.' })
    options!: EmbeddingModelOptionDto[];

    /**
     * The last pass over this campaign's memory, running or finished.
     *
     * Present after a reload, after a restart, and in another browser: the state
     * of the work is on the row, not in the tab that asked for it.
     */
    @ApiPropertyOptional({ type: ReindexJobDto, nullable: true })
    reindex_job?: ReindexJobDto | null;
}

export class ReindexEstimateDto {
    @ApiProperty() fragments!: number;
    @ApiProperty() current_model!: string;
    @ApiProperty() target_model!: string;
    @ApiProperty({ nullable: true, description: 'What re-embedding everything would cost on the table\'s account.' })
    estimated_usd!: number | null;
}

export class ReindexRequestDto {
    @ApiProperty({ description: 'Embedding model to switch to.' })
    model!: string;
}

export class ReindexResultDto {
    @ApiProperty() reindexed!: number;
    @ApiProperty({ description: 'Fragments left on the old model: invisible to search, not lost.' })
    failed!: number;
    @ApiProperty() model!: string;
}

export class PhaseCostEstimateDto {
    @ApiProperty() phase!: string;
    @ApiProperty() provider!: string;
    @ApiProperty() model!: string;
    @ApiProperty() input_tokens!: number;
    @ApiProperty() output_tokens!: number;
    @ApiProperty({ nullable: true, description: 'Null for phases billed per minute of audio rather than per token.' })
    input_per_million!: number | null;
    @ApiProperty({ nullable: true, description: 'Null for phases billed per minute of audio rather than per token.' })
    output_per_million!: number | null;
    @ApiProperty({ nullable: true, description: 'Null when we do not know the price. Not zero.' })
    cost_usd!: number | null;
    @ApiProperty({ enum: ['builtin', 'tenant_override', 'free', 'subscription', 'unknown'] })
    pricing_source!: string;
    @ApiProperty({ description: 'Runs on the table\'s own hardware: time and electricity, not money.' })
    resource_intensive!: boolean;
}

export class SessionCostEstimateDto {
    @ApiProperty() audio_minutes!: number;
    @ApiProperty({ type: [PhaseCostEstimateDto] }) per_phase!: PhaseCostEstimateDto[];
    @ApiProperty({ nullable: true }) total_usd!: number | null;
    @ApiProperty({ nullable: true }) total_eur!: number | null;
    @ApiProperty({ description: 'False when at least one phase has no known price: the total is partial.' })
    pricing_complete!: boolean;
    @ApiProperty({ type: [String] }) resource_intensive_phases!: string[];
    @ApiProperty({ description: 'True when calibrated on this table\'s own history rather than global defaults.' })
    calibrated!: boolean;
}

export class PricingOverrideDto {
    @ApiProperty({ description: 'Model id, or a prefix ending in *.' })
    model!: string;
    @ApiProperty() input_per_million!: number;
    @ApiProperty() output_per_million!: number;
    @ApiProperty({ required: false }) cached_input_per_million?: number;
    /**
     * USD per generated picture.
     *
     * Image models are billed per picture, and without this field the escape
     * hatch never reached them: the two per-token rates above describe a unit
     * they do not consume, so a table facing an unknown price on a portrait had
     * no way at all to declare what they actually pay.
     */
    @ApiProperty({ required: false }) per_image_usd?: number;
}

export class UpdatePricingOverridesDto {
    @ApiProperty({ type: [PricingOverrideDto], description: 'Full set. An empty array clears them.' })
    overrides!: PricingOverrideDto[];
}

export class UpdateCampaignFlowDto {
    @ApiProperty({ description: 'True for the semi-agentic pipeline, false for the linear one.' })
    agentic_summary!: boolean;

    @ApiProperty({
        enum: ['json', 'code'],
        required: false,
        description: 'Tool interface for the agentic flow. Omitted leaves the current choice alone.',
    })
    tool_calling?: ToolCallingMode;

    @ApiProperty({
        required: false,
        description: 'Gemini explicit caching for the agentic flow. Omitted leaves the current choice alone.',
    })
    explicit_cache?: boolean;

    @ApiProperty({
        required: false,
        description: 'Whether the system keeps the Bard\'s memory in step on its own. Omitted leaves the current choice alone.',
    })
    rag_sweep?: boolean;

    @ApiProperty({
        enum: ['chats', 'interactions'],
        required: false,
        description: 'Which Gemini API this table speaks. Omitted leaves the current choice alone.',
    })
    gemini_transport?: GeminiTransport;

    @ApiProperty({
        enum: ['flex', 'standard', 'priority'],
        required: false,
        description: 'Paid capacity tier. Only meaningful on the interactions transport.'
            + ' Omitted leaves the current choice alone.',
    })
    service_tier?: ServiceTier;
}

// ============================================
// STORAGE (BYOB)
// ============================================

export class StorageProviderFieldDto {
    @ApiProperty() name!: string;
    @ApiProperty({ enum: ['text', 'select'] }) kind!: 'text' | 'select';
    @ApiProperty() label!: string;
    @ApiProperty({ nullable: true }) hint!: string | null;
    @ApiProperty({ nullable: true }) placeholder!: string | null;

    @ApiProperty({ nullable: true, description: 'Present for a select: the only accepted values.' })
    options!: { value: string; label: string }[] | null;

    @ApiProperty({ description: 'An empty value falls back to the default rather than failing.' })
    optional!: boolean;
}

export class StorageProviderDto {
    @ApiProperty() id!: string;
    @ApiProperty() label!: string;
    @ApiProperty({ description: 'When it is worth choosing, in one line.' })
    description!: string;

    @ApiProperty({
        nullable: true,
        description: 'GB included free, used to prefill the janitor quota. Null when there is no free plan.',
    })
    free_tier_gb!: number | null;

    @ApiProperty({ description: 'Whether a payment method is asked at signup. For most tables this decides.' })
    card_at_signup!: boolean;

    @ApiProperty({ description: 'Where the table creates its bucket and its keys.' })
    console_url!: string;

    @ApiProperty({ type: [StorageProviderFieldDto], description: 'The non-secret values needed to reach it.' })
    fields!: StorageProviderFieldDto[];

    @ApiProperty({
        description: 'What this provider calls the key pair, and where it keeps it. S3 names help nobody.',
    })
    credential_hint!: { accessKeyId: string; secret: string };
}

export class JanitorSettingsDto {
    @ApiProperty({ description: 'Whether automatic deletion runs on this table\'s bucket at all.' })
    enabled!: boolean;

    @ApiProperty({ nullable: true, description: 'GB the table says its plan includes. Declared, never measured.' })
    quota_gb!: number | null;

    @ApiProperty({ nullable: true, description: 'Days the raw per-speaker audio survives. Null means the instance default.' })
    raw_audio_retention_days!: number | null;

    @ApiProperty({ nullable: true, description: 'Who last decided this, and when. It is an assumption of responsibility.' })
    decided_by!: string | null;

    @ApiProperty({ nullable: true }) decided_at!: number | null;
}

/** What the cleanup step sends: the same policy, plus «I am saying so». */
export class JanitorPatchDto extends JanitorSettingsDto {
    @ApiProperty({
        required: false,
        description: 'True only from the cleanup step. It is what stamps decided_by/decided_at, so a draft saved on an earlier step does not decide on somebody\'s behalf.',
    })
    decided?: boolean;
}

/**
 * What has been recorded and not yet filed, and what is holding it.
 *
 * `reason` is the storage classifier's own kind rather than a sentence, so the
 * page writes it in the reader's language — and so `daily_cap` stays
 * distinguishable from `authentication`, which is the whole point: the same
 * number of waiting files is a provider doing its job in one case and audio
 * going nowhere in the other.
 */
export class ArchiveBacklogDto {
    @ApiProperty({ description: 'Objects recorded and not yet on the bucket.' })
    waiting!: number;

    @ApiProperty({ description: 'Of those, the ones no retry will pick up until somebody acts.' })
    blocked!: number;

    @ApiProperty({ nullable: true, description: 'Commonest failure kind, e.g. daily_cap. Null while simply queued.' })
    reason!: string | null;

    @ApiProperty({ type: Number, nullable: true, description: 'When the nearest retry is due.' })
    resumes_at!: number | null;
}

export class StorageSettingsDto {
    @ApiProperty({ nullable: true, description: 'Registry id of the chosen provider. Null when nothing is configured.' })
    provider!: string | null;

    @ApiProperty({ nullable: true, description: 'The values that provider\'s fields asked for. Never a secret.' })
    endpoint_fields!: Record<string, string> | null;

    @ApiProperty({ nullable: true }) bucket!: string | null;

    @ApiProperty({ nullable: true, description: 'An identifier, not a secret.' })
    access_key_id!: string | null;

    @ApiProperty({ nullable: true, description: 'The endpoint these values resolve to, rebuilt and rechecked on read.' })
    endpoint!: string | null;

    @ApiProperty({ description: 'Whether the secret access key is in the vault. Its value never leaves.' })
    secret_configured!: boolean;

    @ApiProperty({ description: 'An established archive can only be changed through managed migration.' })
    managed_change_required!: boolean;

    @ApiProperty({ nullable: true, description: 'Revision of the active archive profile, not its credential.' })
    active_profile_id!: string | null;

    @ApiProperty({ nullable: true, description: 'Last 4 characters of the secret key. Never the key.' })
    secret_hint!: string | null;

    @ApiProperty({ nullable: true, description: 'Outcome of the last connection test.' })
    verify_status!: SecretVerifyStatus | null;

    @ApiProperty({ nullable: true }) verify_error!: string | null;
    @ApiProperty({ nullable: true }) last_verified_at!: number | null;

    @ApiProperty({ type: JanitorSettingsDto })
    janitor!: JanitorSettingsDto;

    @ApiProperty({ description: 'True when everything needed to store something is present.' })
    usable!: boolean;

    @ApiProperty({
        type: ArchiveBacklogDto,
        description: 'Recordings waiting to reach the bucket, and what they are waiting on.',
    })
    backlog!: ArchiveBacklogDto;
}

export class StorageInventorySummaryDto {
    @ApiProperty({ enum: ['missing', 'queued', 'running', 'completed', 'failed'] })
    state!: 'missing' | 'queued' | 'running' | 'completed' | 'failed';
    @ApiProperty({ type: Number, nullable: true }) indexed_at!: number | null;
    @ApiProperty() objects!: number;
    @ApiProperty() bytes!: number;
    @ApiProperty() owned_objects!: number;
    @ApiProperty() owned_bytes!: number;
    @ApiProperty() exclusive_objects!: number;
    @ApiProperty() exclusive_bytes!: number;
    @ApiProperty() probable_duplicates!: number;
    @ApiProperty() confirmed_duplicates!: number;
    @ApiProperty() conflicts!: number;
    @ApiProperty() unassigned_objects!: number;
    @ApiProperty({ type: Object }) categories!: Record<string, { objects: number; bytes: number }>;
    @ApiProperty({ type: String, nullable: true }) error!: string | null;
}

/**
 * A bucket this table used to write to.
 *
 * Depending on the explicit migration choice, the old store remains a
 * `fallback` read target or is detached. In both cases it remains visible here
 * until the user chooses otherwise; no choice deletes the physical bucket.
 */
export class StorageProfileDto {
    @ApiProperty() id!: string;

    @ApiProperty({ description: 'Registry id of the provider.' })
    provider!: string;

    @ApiProperty({ type: String, nullable: true, description: 'Human name from the registry, when the id still resolves.' })
    provider_label!: string | null;

    @ApiProperty() bucket!: string;

    @ApiProperty({ type: String, nullable: true, description: 'The endpoint the stored values resolve to.' })
    endpoint!: string | null;

    @ApiProperty({
        enum: ['active', 'fallback', 'detached'],
        description: '`active` is written to; `fallback` is only read from; `detached` is neither.',
    })
    status!: 'active' | 'fallback' | 'detached';

    @ApiProperty({ type: String, nullable: true }) verify_status!: string | null;
    @ApiProperty() created_at!: number;
    @ApiProperty({ description: 'When it last changed role — for a fallback, when it was replaced.' })
    updated_at!: number;

    @ApiProperty({ type: () => StorageInventorySummaryDto })
    inventory!: StorageInventorySummaryDto;
}

export class StorageInventoryJobDto {
    @ApiProperty() id!: string;
    @ApiProperty() profile_id!: string;
    @ApiProperty({ enum: ['queued', 'running', 'completed', 'failed'] }) state!: string;
    @ApiProperty({ enum: ['bootstrap', 'profile_change', 'manual', 'read_miss', 'janitor'] }) reason!: string;
    @ApiProperty() objects!: number;
    @ApiProperty() bytes!: number;
    @ApiProperty({ type: String, nullable: true }) error!: string | null;
    @ApiProperty() created_at!: number;
    @ApiProperty({ type: Number, nullable: true }) completed_at!: number | null;
}

export class PutStorageProfileStatusDto {
    @ApiProperty({
        enum: ['fallback', 'detached'],
        description: 'Only these two: the active profile is changed by migrating, not by relabelling it.',
    })
    status!: 'fallback' | 'detached';
}

/**
 * What would stop being readable if this profile were detached.
 *
 * Counted by listing, never by probing key by key: a `HEAD` per object is what
 * exhausted a provider's daily transaction cap once already, and a listing is
 * both cheaper and metered separately.
 */
export class StorageProfileExclusiveDto {
    @ApiProperty({ description: 'Objects present here and on no store still being read.' })
    objects!: number;

    @ApiProperty({ description: 'Their total size in bytes.' })
    bytes!: number;

    @ApiProperty({ type: [String], description: 'A handful of examples, for a human to recognise what they are.' })
    samples!: string[];

    @ApiProperty({ nullable: true, description: 'Set when the count could not be taken; the numbers are then meaningless.' })
    error!: string | null;
}

export class PutStorageSettingsDto {
    @ApiProperty({ description: 'Registry id of the provider.' })
    provider!: string;

    @ApiProperty({ description: 'The values its fields ask for.' })
    endpoint_fields!: Record<string, string>;

    @ApiProperty({
        required: false,
        description: 'Empty while the wizard is still on an earlier step: a half-filled configuration is stored, and simply does not make the table able to record.',
    })
    bucket?: string;

    @ApiProperty({
        required: false,
        description: 'The access key id. Not a secret: the other half is. Empty until the step that asks for it.',
    })
    access_key_id?: string;

    @ApiProperty({
        type: JanitorPatchDto,
        description: 'The deletion policy. Required: choosing it is part of connecting a bucket.',
    })
    janitor!: JanitorPatchDto;
}

export class PutStorageSecretDto {
    @ApiProperty({ description: 'The secret access key. Write-only: no endpoint ever returns it.' })
    value!: string;
}

export class StartStorageMigrationDto extends PutStorageSettingsDto {
    @ApiProperty({ description: 'Candidate secret access key. Write-only and never returned.' })
    secret_access_key!: string;

    @ApiProperty({
        enum: ['copy', 'keep_readonly', 'detach'],
        description: 'Copy this guild\'s data, retain the source for reads, or detach it without copying.',
    })
    mode!: 'copy' | 'keep_readonly' | 'detach';
}

export class StorageTestResultDto {
    @ApiProperty({ enum: ['OK', 'AUTH_FAILED', 'UNREACHABLE', 'UNDECRYPTABLE', 'BUCKET_INVALID'] })
    status!: SecretVerifyStatus;

    @ApiProperty({ nullable: true, description: 'Provider message, trimmed. Never contains the key.' })
    detail!: string | null;

    @ApiProperty({
        nullable: true,
        enum: ['remoteNotConfigured', 'remoteIncompatible', 'remoteBadToken',
            'wakeNoMac', 'shutdownRefused', 'providerNoKey'],
        description: 'Which of the server\'s explanations this is, for the UI to translate. See SecretVerifyResultDto.',
    })
    detail_key?: ServerDetailKey | null;
}

export class StorageUsageDto {
    @ApiProperty({ description: 'Bytes this table is currently keeping in its bucket.' })
    bytes!: number;

    @ApiProperty({ description: 'Objects counted.' })
    objects!: number;

    @ApiProperty({
        nullable: true,
        description: 'Percentage of the declared quota, or null when the table declared none.',
    })
    percent_used!: number | null;

    @ApiProperty({ nullable: true, description: 'Why the count could not be made, when it could not.' })
    error!: string | null;
}

export class ResourceIncidentDto {
    @ApiProperty() id!: string;
    @ApiProperty({ description: '`object-storage` or `ai:<provider>`.' }) resource!: string;
    @ApiProperty() reason!: string;
    @ApiProperty({ nullable: true }) detail!: string | null;
    @ApiProperty() opened_at!: number;
    @ApiProperty() acknowledged!: boolean;
    @ApiProperty() repair_url!: string;
}

export class ResourceChangeDto {
    @ApiProperty() id!: string;
    @ApiProperty({ description: '`object-storage` or `ai:<provider>`.' }) resource!: string;
    @ApiProperty({ enum: ['replace', 'remove', 'disable', 'migrate'] }) action!:
        'replace' | 'remove' | 'disable' | 'migrate';
    @ApiProperty() state!: string;
    @ApiProperty() dependencies!: number;
    /**
     * Present only when the sentence is one the server wrote, so the viewer's
     * dictionary can say it in the viewer's language. A provider's refusal has
     * no key and travels in `error` alone, untranslated: nobody can translate
     * words we did not write.
     */
    @ApiProperty({ nullable: true }) error_key!: ServerDetailKey | null;
    @ApiProperty({ nullable: true }) error!: string | null;
    @ApiProperty() created_at!: number;
}

export class ResourceStatusDto {
    @ApiProperty({ enum: ['healthy', 'maintenance', 'degraded', 'recovering'] })
    state!: 'healthy' | 'maintenance' | 'degraded' | 'recovering';

    @ApiProperty({ type: [ResourceIncidentDto] }) incidents!: ResourceIncidentDto[];
    @ApiProperty({ type: [ResourceChangeDto] }) changes!: ResourceChangeDto[];

    /**
     * What finished in the last hour.
     *
     * A change in progress is a state and shows itself; a change that ended is
     * an event, and it used to be visible only to somebody watching at that
     * second. Whoever started a copy and closed the tab was told nothing —
     * neither that it worked nor that it stopped.
     */
    @ApiProperty({ type: [ResourceChangeDto] }) recent!: ResourceChangeDto[];
}

export class VerifyAndScheduleCredentialDto {
    @ApiProperty({ description: 'Candidate key. Write-only and never returned.' })
    api_key!: string;
}

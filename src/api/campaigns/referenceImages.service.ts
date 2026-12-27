import { randomUUID } from 'crypto';
import {
    BadRequestException,
    ForbiddenException,
    Injectable,
    NotFoundException,
    ServiceUnavailableException,
} from '@nestjs/common';
import type { AuthenticatedRequest } from '../auth/types';
import { canWriteCampaign } from '../../services/campaignAccess';
import { EntityMediaStorage } from '../../services/entityMediaStorage';
import { centreSquare, transformImageVariants } from '../../utils/imageTransform';
import { factionRepository } from '../../db/repositories/FactionRepository';
import { entityScopeKey, referenceImageRepository } from '../../db/repositories/ReferenceImageRepository';
import { entityMediaRepository } from '../../db/repositories/EntityMediaRepository';
import type {
    EntityMediaType,
    ReferenceImageEntry,
    ReferencePresetEntry,
    ReferenceScope,
} from '../../db/types';
import { REFERENCE_SCOPES } from '../../db/types';
import type { ReferenceImage } from '../../bard/llm/image';
import {
    MAX_REFERENCE_IMAGES_CEILING,
    MAX_REFERENCE_LABEL_CHARS,
    ReferenceContractError,
    canonicalEntityReferenceRoles,
    normalizeReferenceSelections,
    defaultReferenceRoles,
    normalizeReferenceInstruction,
    normalizeReferenceLabel,
    normalizeReferenceRoles,
    parseStoredReferenceRoles,
    type ReferenceManifestEntry,
    type ReferenceRole,
} from '../../bard/imageReferences';
import { scratchReferenceRepository } from '../../db/repositories/ScratchReferenceRepository';
import {
    MAX_PRESETS_PER_CAMPAIGN,
    MAX_PRESET_ENTRIES,
    referencePresetRepository,
} from '../../db/repositories/ReferencePresetRepository';
import { SUBJECT_KIND, subjectFacts } from '../../bard/entityFacts';
import { logger } from '../../utils/logger';
import type { ReferenceImageDto, UpdateReferenceImageDto } from './dto/referenceImage.dto';
import type { ReferenceCandidateDto } from './dto/imageGeneration.dto';
import type {
    ReferencePresetDto,
    ReferenceSelectionDto,
    SaveReferencePresetDto,
} from './dto/referenceImage.dto';

const log = logger('ReferenceImages');

/**
 * The pictures a generation draws *from*.
 *
 * Three scopes, because the look of a portrait comes from three different
 * records. The campaign's art direction says what the gallery as a whole should
 * look like. A faction's livery says what its members wear — the fact that makes
 * a guard captain recognisable as one of the Vergini di Ferro, and the fact no
 * amount of searching for her name will find, because it is written on the
 * faction. And the entity's own accepted portrait keeps a face the same across
 * regenerations instead of re-rolling it.
 *
 * They are stored through the same object store as the portraits, under their
 * own prefix: same bucket, same credentials, same absence of a new env var.
 */
/**
 * How long a one-time reference waits to be attached to a job.
 *
 * It is a scratch pad, not storage: a picture handed to the attempts at one
 * portrait and then forgotten. Durability here is transport durability, not
 * cataloguing: it is never added to the gallery or the permanent reference
 * collection, and it goes the moment the person keeps or discards the picture
 * it helped draw — or, if they walk away instead, when it expires.
 */
const SCRATCH_TTL_MS = 30 * 60 * 1000;
const ATTACHED_SCRATCH_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export class ReferenceUnavailableError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ReferenceUnavailableError';
    }
}

function entityKindFromScopeKey(scopeKey: string) {
    const [rawType] = scopeKey.split(':', 1);
    return SUBJECT_KIND[rawType as EntityMediaType] ?? 'person';
}

@Injectable()
export class ReferenceImagesService {
    private readonly storage = new EntityMediaStorage();

    list(request: AuthenticatedRequest, scope: ReferenceScope, scopeKey: string): ReferenceImageDto[] {
        const campaignId = request.campaignId!;
        return referenceImageRepository
            .listForScope(campaignId, scope, this.normalizeKey(campaignId, scope, scopeKey))
            .map(toReferenceImageDto);
    }

    /**
     * Everything that *could* be sent with one generation.
     *
     * Three sources, in weight order — the campaign's art direction, the livery
     * of the factions this subject serves, and the subject's own pictures. The
     * last of these is the gallery itself rather than a copy of it: a table that
     * uploads three pictures of their character has already said what it looks
     * like, and asking them to upload the same files again as "references"
     * would be a filing chore dressed up as a feature.
     */
    candidates(
        campaignId: number,
        entityType: EntityMediaType,
        entityKey: string,
        factionNames: string[] = [],
        subjectName: string | null = null,
    ): ReferenceCandidateDto[] {
        const fromReferences = (scope: ReferenceScope, key: string, named: string | null = null) =>
            referenceImageRepository
            .listForScope(campaignId, scope, key)
            .map(row => ({
                id: `reference:${row.id}`,
                scope: row.scope,
                imageUrl: `/api/v1/campaigns/${campaignId}/references/${row.id}/image`,
                label: row.label ?? named,
                roles: parseStoredReferenceRoles(row.roles_json, defaultReferenceRoles(row.scope)),
                instruction: row.instruction,
                auto_selected: row.auto_select === 1,
            }));

        return [
            ...fromReferences('campaign', ''),
            ...factionNames.flatMap(name => {
                const faction = factionRepository.findFactionByName(campaignId, name);
                return faction?.short_id ? fromReferences('faction', faction.short_id, faction.name) : [];
            }),
            ...entityMediaRepository.listForEntity(campaignId, entityType, entityKey).map(row => ({
                id: `media:${row.id}`,
                scope: 'entity' as const,
                imageUrl: `/api/v1/campaigns/${campaignId}/media/${row.id}/display`,
                label: row.alt_text ?? subjectName,
                roles: canonicalEntityReferenceRoles(
                    SUBJECT_KIND[row.entity_type],
                    parseStoredReferenceRoles(row.reference_roles_json, defaultReferenceRoles('entity')),
                ),
                instruction: row.reference_instruction,
                // The current portrait is always pertinent. Other gallery
                // pictures opt in explicitly through their persistent default.
                auto_selected: row.is_primary === 1 || row.reference_auto_select === 1,
            })),
        ];
    }

    /**
     * Loads the pictures somebody actually chose.
     *
     * Nothing is loaded unasked: each reference is input tokens on the table's
     * own account, so an empty list means an empty list. A chosen reference is
     * binding: unreadable input fails before the paid provider call instead of
     * silently producing a different character.
     */
    snapshotChosen(
        campaignId: number,
        selections: Array<{
            id: string;
            roles?: ReferenceRole[];
            instruction?: string | null;
            priority?: number;
            /** Whose picture this is, when the caller knows and the record does not. */
            label?: string | null;
        }>,
        /**
         * The name to fall back on for a picture of the subject itself.
         *
         * A reference reaches the model as `Input image 3 (<label>)`, and until
         * this existed an untitled picture arrived as `(entity)` or `(faction)`.
         * With one subject that was merely vague; with a cast in the prompt it is
         * the ambiguity that makes a model paint the wrong face on the wrong
         * body, so every input that can be named is named.
         */
        subjectName: string | null = null,
    ): ReferenceManifestEntry[] {
        return selections.map((selection, index) => {
            const candidate = this.resolveMetadata(campaignId, selection.id);
            if (!candidate) {
                throw new ReferenceUnavailableError(`Selected reference ${selection.id} is unavailable`);
            }
            return {
                id: selection.id,
                scope: candidate.scope,
                label: selection.label
                    ?? candidate.label
                    ?? (candidate.scope === 'entity' ? subjectName : null),
                // Entity pictures are complete identity records. Client-side
                // tags are accepted for wire compatibility but cannot narrow
                // that contract back to a generic identity hint.
                roles: candidate.scope === 'entity'
                    ? candidate.roles
                    : selection.roles ?? candidate.roles,
                instruction: selection.instruction === undefined
                    ? candidate.instruction
                    : selection.instruction,
                priority: selection.priority ?? index + 1,
            };
        });
    }

    /**
     * Hands the one-time inputs to the job about to use them.
     *
     * A second generation of the same portrait takes them over from the first:
     * the job named here is the one whose decision will delete them.
     */
    attachScratch(campaignId: number, jobId: string, manifest: ReferenceManifestEntry[]): void {
        const ids = scratchIds(manifest);
        try {
            if (scratchReferenceRepository.attachManyToJob(
                campaignId,
                ids,
                jobId,
                Date.now() + ATTACHED_SCRATCH_TTL_MS,
            )) return;
        } catch (error) {
            if ((error as Error).message !== 'SCRATCH_REFERENCE_ATTACH_RACE') throw error;
        }
        throw new ReferenceUnavailableError('One or more one-time references are unavailable');
    }

    async collectChosen(
        campaignId: number,
        manifest: ReferenceManifestEntry[],
        jobId: string,
    ): Promise<ReferenceImage[]> {
        if (manifest.length === 0) return [];
        if (!this.storage.isEnabled()) {
            throw new ReferenceUnavailableError('Reference image storage is not configured');
        }

        const loaded: ReferenceImage[] = [];
        if (manifest.length > MAX_REFERENCE_IMAGES_CEILING) {
            throw new ReferenceUnavailableError(
                `At most ${MAX_REFERENCE_IMAGES_CEILING} reference images may be loaded`,
            );
        }
        for (const directive of [...manifest].sort((a, b) => a.priority - b.priority)) {
            // A reference asked only for material is not a view, and must not
            // arrive as one. `withoutBorrowedFrame` already strips the two tags
            // that claim a whole input from a place, and the contract says in so
            // many words never to reproduce an input's framing — and a scene still
            // came back as its location reference re-edited. What it could not say
            // is that the reference was 1376x768 against a 1600x893 output: the
            // same aspect ratio, which is an invitation to edit that no sentence
            // outranks. So the frame is taken away rather than argued with.
            //
            // A reference sheet is the exception, and it is the same argument
            // arriving from the other end: the frame is taken away because a
            // frame is what gets copied, and a sheet of separate studies on a
            // flat ground is not a frame. Squaring one would throw away two of
            // its three studies — which is the whole reason it was drawn.
            const crop = (bytes: Buffer, isSheet = false) => (isMaterialOnly(directive.roles) && !isSheet
                ? centreSquare(bytes)
                : Promise.resolve(bytes));
            const { id } = directive;
            const [kind, key] = id.split(':', 2);
            if (!key) throw new ReferenceUnavailableError(`Selected reference ${id} is invalid`);

            if (kind === 'reference') {
                const row = referenceImageRepository.getById(campaignId, key);
                if (!row) throw new ReferenceUnavailableError(`Selected reference ${id} no longer exists`);
                const bytes = await this.readBytes(row.object_key);
                if (!bytes) throw new ReferenceUnavailableError(`Selected reference ${id} cannot be read`);
                loaded.push({ ...directive, bytes: await crop(bytes), mimeType: row.mime_type });
                continue;
            }

            if (kind === 'media') {
                const row = entityMediaRepository.getById(campaignId, key);
                if (!row) throw new ReferenceUnavailableError(`Selected reference ${id} no longer exists`);
                const bytes = await this.readBytes(row.display_object_key);
                if (!bytes) throw new ReferenceUnavailableError(`Selected reference ${id} cannot be read`);
                loaded.push({
                    ...directive,
                    bytes: await crop(bytes, row.is_reference_sheet === 1),
                    mimeType: 'image/webp',
                });
                continue;
            }

            if (kind === 'scratch') {
                const row = scratchReferenceRepository.getById(campaignId, key);
                if (!row || row.job_id !== jobId || row.expires_at <= Date.now()) {
                    throw new ReferenceUnavailableError(`One-time reference ${directive.label ?? key} is unavailable`);
                }
                const bytes = await this.readBytes(row.object_key);
                if (!bytes) throw new ReferenceUnavailableError(`One-time reference ${directive.label ?? key} cannot be read`);
                loaded.push({ ...directive, bytes: await crop(bytes), mimeType: row.mime_type });
                continue;
            }

            throw new ReferenceUnavailableError(`Selected reference ${id} has an unknown kind`);
        }
        return loaded;
    }

    /**
     * Takes a picture for this generation only.
     *
     * It never reaches the gallery or permanent reference table. It does reach
     * object storage, because the generation job is durable and may run after a
     * restart; the row and object expire automatically.
     */
    async holdScratch(
        request: AuthenticatedRequest,
        file: Buffer,
        label: string | null,
    ): Promise<ReferenceCandidateDto> {
        const campaignId = request.campaignId!;
        this.assertCanWrite(request);
        if (!this.storage.isEnabled()) {
            throw new ServiceUnavailableException('Entity media storage is not configured');
        }

        const held = await this.storeScratch({
            campaignId,
            guildId: request.guildAccess!.guildId,
            userId: request.webSession.discordUserId,
            file,
            label,
        });

        return {
            id: held.id,
            scope: 'scratch',
            imageUrl: `data:image/webp;base64,${held.thumbnail.toString('base64')}`,
            label: held.label,
            roles: held.roles,
            instruction: null,
            auto_selected: true,
        };
    }

    /**
     * The same deposit, without an HTTP request around it.
     *
     * `holdScratch` above is an upload: it authorises, then stores. The scene's
     * «correct this» stores a picture the server itself produced — the attempt
     * being corrected, read back out of its own job — and has already authorised
     * by the time it gets here. Splitting the two keeps one copy of the write:
     * the object first, the row second, and the object swept if the row fails,
     * which is the ordering a half-written reference would otherwise break.
     */
    async storeScratch(input: {
        campaignId: number;
        guildId: string;
        userId: string;
        file: Buffer;
        label: string | null;
        roles?: ReferenceRole[];
    }): Promise<{ id: string; label: string | null; roles: ReferenceRole[]; thumbnail: Buffer }> {
        if (!this.storage.isEnabled()) {
            throw new ServiceUnavailableException('Entity media storage is not configured');
        }
        const roles = input.roles ?? defaultReferenceRoles('scratch');
        const variants = await transformImageVariants(input.file);
        // The guild leads the key. It used to start at the campaign, which made
        // `references/` the one picture prefix an erasure could not attribute to
        // a server — and, under BYOB, the one that could not say which bucket it
        // belongs to. Keys written before this stay readable on the operator's.
        const objectKey =
            `references/${input.guildId}/${input.campaignId}/scratch/${randomUUID()}.webp`;
        await this.storage.put(objectKey, variants.display);
        let saved;
        try {
            saved = scratchReferenceRepository.add({
                campaign_id: input.campaignId,
                object_key: objectKey,
                mime_type: 'image/webp',
                width: variants.width,
                height: variants.height,
                size_bytes: variants.display.length,
                label: input.label?.trim() || null,
                roles_json: JSON.stringify(roles),
                instruction: null,
                uploaded_by: input.userId,
                expires_at: Date.now() + SCRATCH_TTL_MS,
            });
        } catch (error) {
            await this.storage.delete(objectKey).catch(() => undefined);
            throw error;
        }

        return {
            id: `scratch:${saved.id}`,
            label: saved.label,
            roles,
            thumbnail: variants.thumbnail,
        };
    }

    async add(
        request: AuthenticatedRequest,
        scope: ReferenceScope,
        scopeKey: string,
        file: Buffer,
        label: string | null,
        metadata?: { roles?: unknown; instruction?: unknown; autoSelect?: unknown },
    ): Promise<ReferenceImageDto> {
        const campaignId = request.campaignId!;
        this.assertCanWrite(request);
        if (!this.storage.isEnabled()) {
            throw new ServiceUnavailableException('Entity media storage is not configured');
        }
        if (scope === 'entity') {
            // The entity reference is the portrait the sheet already carries; it
            // is written when one is accepted, not uploaded by hand.
            throw new BadRequestException('An entity\'s own reference is set by keeping a generated portrait');
        }

        const key = this.normalizeKey(campaignId, scope, scopeKey);
        let roles: ReferenceRole[];
        let instruction: string | null;
        try {
            roles = metadata?.roles === undefined
                ? defaultReferenceRoles(scope)
                : normalizeReferenceRoles(metadata.roles);
            instruction = normalizeReferenceInstruction(metadata?.instruction);
            label = normalizeReferenceLabel(label);
        } catch (error) {
            if (error instanceof ReferenceContractError) throw new BadRequestException(error.message);
            throw error;
        }
        const autoSelect = metadata?.autoSelect === undefined
            ? true
            : metadata.autoSelect === true || metadata.autoSelect === 'true';
        const variants = await transformImageVariants(file);
        const objectKey =
            `references/${request.guildAccess!.guildId}/${campaignId}/${scope}/${randomUUID()}.webp`;
        await this.storage.put(objectKey, variants.display);

        const { saved, evicted } = referenceImageRepository.add({
            campaign_id: campaignId,
            scope,
            scope_key: key,
            object_key: objectKey,
            mime_type: 'image/webp',
            width: variants.width,
            height: variants.height,
            size_bytes: variants.display.length,
            label,
            roles_json: JSON.stringify(roles),
            instruction,
            auto_select: autoSelect ? 1 : 0,
            uploaded_by: request.webSession.discordUserId,
        });

        await this.forget(evicted);
        return toReferenceImageDto(saved);
    }

    update(
        request: AuthenticatedRequest,
        id: string,
        body: UpdateReferenceImageDto,
    ): ReferenceImageDto {
        this.assertCanWrite(request);
        const existing = referenceImageRepository.getById(request.campaignId!, id);
        if (!existing) throw new NotFoundException('No such reference image');
        let roles: ReferenceRole[];
        let instruction: string | null;
        // The note is what tells one picture from another in a list of six, so
        // it is correctable here rather than only at upload. Left out of the
        // body it keeps its current value; sent as null it is cleared.
        let label: string | null;
        try {
            roles = body.roles === undefined
                ? parseStoredReferenceRoles(existing.roles_json, defaultReferenceRoles(existing.scope))
                : normalizeReferenceRoles(body.roles);
            instruction = normalizeReferenceInstruction(body.instruction);
            label = body.label === undefined ? existing.label : normalizeReferenceLabel(body.label);
        } catch (error) {
            if (error instanceof ReferenceContractError) throw new BadRequestException(error.message);
            throw error;
        }
        const updated = referenceImageRepository.updateMetadata(request.campaignId!, id, {
            label,
            roles_json: JSON.stringify(roles),
            instruction,
            auto_select: body.auto_select === undefined
                ? existing.auto_select
                : body.auto_select ? 1 : 0,
        });
        return toReferenceImageDto(updated!);
    }

    async remove(request: AuthenticatedRequest, id: string): Promise<void> {
        this.assertCanWrite(request);
        const removed = referenceImageRepository.remove(request.campaignId!, id);
        if (!removed) throw new NotFoundException('No such reference image');
        await this.forget([removed]);
    }

    async read(campaignId: number, id: string): Promise<{ bytes: Buffer; mimeType: string } | null> {
        const row = referenceImageRepository.getById(campaignId, id);
        if (!row) return null;
        const bytes = await this.readBytes(row.object_key);
        return bytes ? { bytes, mimeType: row.mime_type } : null;
    }

    parseScope(raw: unknown): ReferenceScope {
        if (typeof raw !== 'string' || !REFERENCE_SCOPES.includes(raw as ReferenceScope)) {
            throw new BadRequestException(`scope must be one of: ${REFERENCE_SCOPES.join(', ')}`);
        }
        return raw as ReferenceScope;
    }

    /**
     * Deletes one-time inputs once the picture they fed has been decided.
     *
     * Only the inputs this job still owns: a later generation of the same
     * portrait takes them over, and keeping or discarding the earlier picture
     * must not pull the bytes out from under the attempt now in flight.
     */
    async releaseScratch(
        campaignId: number,
        manifest: ReferenceManifestEntry[],
        jobId: string,
    ): Promise<void> {
        for (const id of scratchIds(manifest)) {
            const row = scratchReferenceRepository.getById(campaignId, id);
            if (!row || row.job_id !== jobId) continue;
            try {
                await this.storage.delete(row.object_key);
                scratchReferenceRepository.remove(campaignId, id);
            } catch (error) {
                // Preserve the row so the janitor retains a pointer it can use
                // to retry deletion after the object store recovers.
                log.warn(`Could not release one-time reference ${row.object_key}: ${(error as Error).message}`);
            }
        }
    }

    /**
     * Keeps one-time inputs alive for one more attempt, briefly.
     *
     * A generation that failed is the one a person retries immediately, usually
     * with the very same pictures — losing them here would be the same dead end
     * as before. But no keep-or-discard will ever come for that job, so the
     * lease drops back to the short one an unused upload gets.
     */
    holdScratchAfterFailure(campaignId: number, manifest: ReferenceManifestEntry[]): void {
        scratchReferenceRepository.refreshExpiry(
            campaignId,
            scratchIds(manifest),
            Date.now() + SCRATCH_TTL_MS,
        );
    }

    /**
     * The named selections this campaign has saved.
     *
     * Entries that no longer resolve are dropped on the way out rather than on
     * the way in: a preset outlives the pictures it names, and a recipe that
     * lost one ingredient is still worth applying for the rest.
     */
    listPresets(campaignId: number): ReferencePresetDto[] {
        return referencePresetRepository.list(campaignId)
            .map(row => this.presetDto(campaignId, row, true));
    }

    private presetDto(
        campaignId: number,
        row: ReferencePresetEntry,
        dropMissing = false,
    ): ReferencePresetDto {
        const entries = this.parsePreset(row.entries_json);
        return {
            id: row.id,
            name: row.name,
            entity_type: row.entity_type,
            entity_key: row.entity_key,
            entries: dropMissing
                ? entries.filter(entry => this.resolveMetadata(campaignId, entry.id) !== null)
                : entries,
            created_at: row.created_at,
        };
    }

    async savePreset(
        request: AuthenticatedRequest,
        body: SaveReferencePresetDto,
    ): Promise<ReferencePresetDto> {
        const campaignId = request.campaignId!;
        this.assertCanWrite(request);

        const name = String(body?.name ?? '').trim();
        if (!name) throw new BadRequestException('A preset needs a name');
        if (name.length > MAX_REFERENCE_LABEL_CHARS) {
            throw new BadRequestException(`A preset name must not exceed ${MAX_REFERENCE_LABEL_CHARS} characters`);
        }

        let entries;
        try {
            entries = normalizeReferenceSelections(body?.entries, undefined);
        } catch (error) {
            if (error instanceof ReferenceContractError) throw new BadRequestException(error.message);
            throw error;
        }
        if (entries.length === 0) throw new BadRequestException('A preset needs at least one reference');
        // A variant is one concrete visual state, represented by one image.
        if (entries.length > MAX_PRESET_ENTRIES) {
            throw new BadRequestException(
                'A variant must contain exactly one reference image',
            );
        }

        // A look belongs to whoever it is a look *of*. The generator knows,
        // because it is open on that subject; a preset saved from anywhere else
        // is a free-standing recipe and stays unattached.
        const key = String(body?.entity_key ?? '');
        const subject = body?.entity_type
            // `subjectFacts` and not the media service: this needs the *public*
            // id, which is what a mention and a prompt speak, and it answers null
            // rather than throwing for a subject this campaign does not have.
            ? subjectFacts(campaignId, body.entity_type, key)
            : null;
        if (body?.entity_type && !subject) {
            throw new BadRequestException('That look names a subject this campaign does not have');
        }
        // Saving a recipe that names a picture this campaign does not have would
        // produce a preset that is broken the moment it is created.
        for (const entry of entries) {
            if (!this.resolveMetadata(campaignId, entry.id)) {
                throw new BadRequestException(`Selected reference ${entry.id} is unavailable`);
            }
        }

        // A look outlives the request that made it, and a one-time upload does
        // not: a scratch picture is deleted within the hour. So the ones chosen
        // here are promoted to permanent references first, which is also what
        // makes «upload new pictures straight into a look» work at all. They are
        // filed with `auto_select` off: a look is applied by name, and one that
        // also arrived ticked on every generation would stop being a variant.
        const durable = await this.promoteScratch(request, entries, subject ? {
            type: body.entity_type!,
            key,
        } : null);

        try {
            const saved = referencePresetRepository.save({
                campaignId,
                name,
                entityType: subject ? body.entity_type! : null,
                entityKey: subject ? key : null,
                entriesJson: JSON.stringify(durable),
                createdBy: request.webSession.discordUserId,
            });
            return this.presetDto(campaignId, saved);
        } catch (error) {
            if ((error as Error).message === 'PRESET_LIMIT_REACHED') {
                throw new BadRequestException(
                    `A campaign may keep at most ${MAX_PRESETS_PER_CAMPAIGN} presets`,
                );
            }
            throw error;
        }
    }

    deletePreset(request: AuthenticatedRequest, id: string): void {
        this.assertCanWrite(request);
        if (!referencePresetRepository.remove(request.campaignId!, id)) {
            throw new NotFoundException('Preset not found');
        }
    }

    /**
     * Turns one-time uploads in a selection into catalogued references.
     *
     * Everything else passes through untouched: a look is allowed to mix
     * pictures already in the campaign with pictures uploaded for it, each
     * keeping its own tags, and this is the only step where the two differ.
     */
    private async promoteScratch(
        request: AuthenticatedRequest,
        entries: Array<{ id: string; roles?: ReferenceRole[]; instruction?: string | null; priority?: number }>,
        subject: { type: EntityMediaType; key: string } | null,
    ): Promise<Array<{ id: string; roles: ReferenceRole[]; instruction: string | null; priority: number }>> {
        const campaignId = request.campaignId!;
        const promoted: Array<{
            id: string;
            roles: ReferenceRole[];
            instruction: string | null;
            priority: number;
        }> = [];

        for (const [index, entry] of entries.entries()) {
            const metadata = this.resolveMetadata(campaignId, entry.id)!;
            const roles = subject
                ? canonicalEntityReferenceRoles(SUBJECT_KIND[subject.type], metadata.roles)
                : entry.roles ?? metadata.roles;
            const instruction = entry.instruction === undefined ? metadata.instruction : entry.instruction;
            const priority = entry.priority ?? index + 1;

            if (!entry.id.startsWith('scratch:')) {
                promoted.push({ id: entry.id, roles, instruction, priority });
                continue;
            }

            const scratch = scratchReferenceRepository.getById(campaignId, entry.id.slice('scratch:'.length));
            if (!scratch) throw new BadRequestException(`Selected reference ${entry.id} is unavailable`);

            const scope: ReferenceScope = subject ? 'entity' : 'campaign';
            const scopeKey = subject ? entityScopeKey(subject.type, subject.key) : '';
            const bytes = await this.readBytes(scratch.object_key);
            if (!bytes) throw new BadRequestException(`Selected reference ${entry.id} is unavailable`);
            const objectKey =
                `references/${request.guildAccess!.guildId}/${campaignId}/${scope}/${randomUUID()}.webp`;
            await this.storage.put(objectKey, bytes);

            const { saved, evicted } = referenceImageRepository.add({
                campaign_id: campaignId,
                scope,
                scope_key: scopeKey,
                object_key: objectKey,
                mime_type: 'image/webp',
                width: scratch.width,
                height: scratch.height,
                size_bytes: scratch.size_bytes,
                label: scratch.label,
                roles_json: JSON.stringify(roles),
                instruction,
                auto_select: 0,
                uploaded_by: request.webSession.discordUserId,
            });
            await this.forget(evicted);
            promoted.push({ id: `reference:${saved.id}`, roles, instruction, priority });
        }

        return promoted;
    }

    private parsePreset(raw: string): ReferenceSelectionDto[] {
        try {
            const parsed = normalizeReferenceSelections(JSON.parse(raw), undefined);
            return parsed.map((entry, index) => ({
                id: entry.id,
                roles: entry.roles ?? [],
                instruction: entry.instruction ?? null,
                priority: entry.priority ?? index + 1,
            }));
        } catch {
            // A row written by a version that shaped these differently is worth
            // less than a crash: it comes back empty and can be saved again.
            return [];
        }
    }

    private resolveMetadata(
        campaignId: number,
        id: string,
    ): Pick<ReferenceManifestEntry, 'scope' | 'label' | 'roles' | 'instruction'> | null {
        const [kind, key] = id.split(':', 2);
        if (!key) return null;

        if (kind === 'reference') {
            const row = referenceImageRepository.getById(campaignId, key);
            return row ? {
                scope: row.scope,
                // A livery is only recognisable as *whose* livery it is, and the
                // faction's short id is right there in `scope_key`.
                label: row.label ?? (row.scope === 'faction'
                    ? factionRepository.getFactionByShortId(campaignId, row.scope_key)?.name ?? null
                    : null),
                roles: row.scope === 'entity'
                    ? canonicalEntityReferenceRoles(
                        entityKindFromScopeKey(row.scope_key),
                        parseStoredReferenceRoles(row.roles_json, defaultReferenceRoles(row.scope)),
                    )
                    : parseStoredReferenceRoles(row.roles_json, defaultReferenceRoles(row.scope)),
                instruction: row.instruction,
            } : null;
        }
        if (kind === 'media') {
            const row = entityMediaRepository.getById(campaignId, key);
            return row ? {
                scope: 'entity',
                label: row.alt_text,
                roles: canonicalEntityReferenceRoles(
                    SUBJECT_KIND[row.entity_type],
                    parseStoredReferenceRoles(row.reference_roles_json, defaultReferenceRoles('entity')),
                ),
                instruction: row.reference_instruction,
            } : null;
        }
        if (kind === 'scratch') {
            const row = scratchReferenceRepository.getById(campaignId, key);
            // Being attached to a job says the picture is in use, not that it is
            // spent: the same file has to survive «generate again» until the
            // person keeps or discards what it produced.
            if (!row || row.expires_at <= Date.now()) return null;
            return {
                scope: 'scratch',
                label: row.label,
                roles: parseStoredReferenceRoles(row.roles_json, defaultReferenceRoles('scratch')),
                instruction: row.instruction,
            };
        }
        return null;
    }

    private assertCanWrite(request: AuthenticatedRequest): void {
        const canWrite = canWriteCampaign(request.campaignId!, request.webSession.discordUserId, {
            guildCanManage: request.guildAccess?.canManage ?? false,
        });
        if (!canWrite) throw new ForbiddenException('You must be part of this campaign to change its references');
    }

    /** A campaign reference has no key; a faction one must name a faction of this campaign. */
    private normalizeKey(campaignId: number, scope: ReferenceScope, scopeKey: string): string {
        if (scope === 'campaign') return '';
        const key = (scopeKey ?? '').trim();
        if (!key) throw new BadRequestException('This scope needs the entity it refers to');
        if (scope === 'faction' && !factionRepository.getFactionByShortId(campaignId, key)) {
            throw new NotFoundException('Faction not found');
        }
        return key;
    }

    private async readBytes(objectKey: string): Promise<Buffer | null> {
        try {
            const result = await this.storage.read(objectKey);
            return result?.body ?? null;
        } catch (error) {
            log.warn(`Reference image unreadable: ${(error as Error).message}`);
            return null;
        }
    }

    private async forget(rows: ReferenceImageEntry[]): Promise<void> {
        for (const row of rows) {
            try {
                await this.storage.delete(row.object_key);
            } catch (error) {
                log.warn(`Orphaned reference object ${row.object_key}: ${(error as Error).message}`);
            }
        }
    }
}

/** The bare ids of the one-time entries in a manifest, in manifest order. */
function scratchIds(manifest: ReferenceManifestEntry[]): string[] {
    return manifest
        .filter(reference => reference.id.startsWith('scratch:'))
        .map(reference => reference.id.slice('scratch:'.length));
}

function toReferenceImageDto(row: ReferenceImageEntry): ReferenceImageDto {
    return {
        id: row.id,
        imageUrl: `/api/v1/campaigns/${row.campaign_id}/references/${row.id}/image`,
        scope: row.scope,
        scope_key: row.scope_key,
        width: row.width,
        height: row.height,
        label: row.label,
        roles: parseStoredReferenceRoles(row.roles_json, defaultReferenceRoles(row.scope)),
        instruction: row.instruction,
        auto_select: row.auto_select === 1,
        created_at: row.created_at,
    };
}

/**
 * True when every tag this input carries asks for material and none for a view.
 *
 * The three place tags plus the three object ones: stone, terrain, shape, wear.
 * A picture that also claims `whole_image`, `subject_identity`, `background`,
 * `pose_composition` or `style` has been given a say over the frame by somebody,
 * and that decision is not ours to crop away.
 */
const MATERIAL_ROLES = new Set<ReferenceRole>([
    'architecture', 'landscape', 'materials', 'form', 'ornament', 'wear',
]);

function isMaterialOnly(roles: ReferenceRole[]): boolean {
    return roles.length > 0 && roles.every(role => MATERIAL_ROLES.has(role));
}

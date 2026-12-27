import {
    BadRequestException,
    Body,
    ConflictException,
    Controller,
    ForbiddenException,
    Get,
    HttpCode,
    NotFoundException,
    Param,
    Patch,
    Post,
    Put,
    Req,
    UseGuards,
} from '@nestjs/common';
import {
    ApiAcceptedResponse,
    ApiBadRequestResponse,
    ApiConflictResponse,
    ApiCreatedResponse,
    ApiForbiddenResponse,
    ApiNotFoundResponse,
    ApiOkResponse,
} from '@nestjs/swagger';
import { SessionGuard } from '../auth/session.guard';
import { AuthenticatedRequest } from '../auth/types';
import { CampaignAccessGuard } from './campaignAccess.guard';
import { CampaignWriteGuard } from './campaignWrite.guard';
import { CampaignMasterGuard } from './campaignMaster.guard';
import { assertMutationOrigin } from '../common/mutationOrigin';
import { optionalText, requiredText } from '../common/text';
import { isHandWritten, setDescriptionOwnership } from '../../services/descriptionOwnership';
import { db } from '../../db';
import { characterRepository } from '../../db/repositories/CharacterRepository';
import { phaseConfigFor } from '../../bard/config';
import { scopeForCampaign } from '../../bard/ai/scope';
import { ensureMembership, getCampaignRole } from '../../services/campaignAccess';
import {
    BioRegenEstimateDto,
    BioRegenStartDto,
    CharacterSheetDto,
    CharacterSheetPatchDto,
} from './dto/table.dto';
import { CharacterBioService } from './characterBio.service';
import { renameEntityCascade } from '../../services/entityRename';

const NAME_MAX_CHARS = 80;
const DESCRIPTION_MAX_CHARS = 4000;

interface CharacterRow {
    id: number;
    short_id: string | null;
    user_id: string;
    status: string;
    retired_at: number | null;
    character_name: string | null;
    race: string | null;
    class: string | null;
    description: string | null;
    is_manual: number | null;
    /** Read to answer who keeps the biography; never returned, it is the same text twice. */
    manual_description?: string | null;
}

const parseText = requiredText;
const parseOptionalText = optionalText;

function toSheetDto(row: CharacterRow): CharacterSheetDto {
    return {
        short_id: row.short_id,
        id: row.id,
        status: row.status,
        retired_at: row.retired_at,
        user_id: row.user_id,
        character_name: row.character_name,
        race: row.race,
        class: row.class,
        description: row.description,
        is_manual: row.is_manual === 1,
        // A claim about the prose, not about the row: `is_manual` above says a person made
        // this sheet, and `$rebuild` reads that one to skip the character whole.
        description_is_manual: isHandWritten(row),
    };
}

/**
 * The character sheet, writable: the web counterpart of the retired `$iam`
 * flow and `$bio`.
 *
 * Until now the web showed characters read-only, so changing class or race
 * meant going back to Discord. `characters` deliberately stays outside the
 * parametric CRUD: the row is born from a Discord user, not from a world
 * record, and "create"/"delete" are not the right operations there.
 */
@Controller('api/v1/campaigns')
@UseGuards(SessionGuard, CampaignAccessGuard)
export class CharactersController {
    constructor(private readonly bios: CharacterBioService) {}

    /**
     * One's own sheet — the character being played now.
     *
     * Kept as the active-sheet compatibility endpoint. The current UI joins
     * explicitly, creates the first sheet in setup, then edits by public id.
     */
    @Put(':campaignId/characters/me')
    @ApiOkResponse({ type: CharacterSheetDto })
    @ApiBadRequestResponse({ description: 'Invalid or oversized field.' })
    @ApiConflictResponse({ description: 'Another character at this table already has that name.' })
    async upsertOwn(
        @Req() request: AuthenticatedRequest,
        @Body() body: CharacterSheetPatchDto,
    ): Promise<CharacterSheetDto> {
        assertMutationOrigin(request);
        const campaignId = request.campaignId!;
        const userId = request.webSession.discordUserId;

        this.assertPlayer(campaignId, userId);
        ensureMembership(campaignId, userId);
        const active = characterRepository.getActiveCharacter(userId, campaignId);
        const id = active?.id ?? (() => {
            const name = parseText(body?.character_name, 'character_name', NAME_MAX_CHARS);
            this.assertNameFree(campaignId, 0, name);
            return characterRepository.createCharacter(userId, campaignId, name);
        })();
        await this.applySheet(campaignId, id, body, true);
        return this.readSheetById(campaignId, id);
    }

    /** Creates a real sheet; a second one waits inactive until chosen in Party. */
    @Post(':campaignId/characters/me')
    @ApiCreatedResponse({ type: CharacterSheetDto })
    @ApiConflictResponse({ description: 'A DM cannot own characters in this campaign, or the name is taken.' })
    async createOwn(
        @Req() request: AuthenticatedRequest,
        @Body() body: CharacterSheetPatchDto,
    ): Promise<CharacterSheetDto> {
        assertMutationOrigin(request);
        const campaignId = request.campaignId!;
        const userId = request.webSession.discordUserId;
        this.assertPlayer(campaignId, userId);
        if (getCampaignRole(campaignId, userId) === null) {
            throw new ForbiddenException('Join this campaign before creating a character');
        }
        const name = parseText(body?.character_name, 'character_name', NAME_MAX_CHARS);
        this.assertNameFree(campaignId, 0, name);
        const id = characterRepository.createCharacter(userId, campaignId, name);
        await this.applySheet(campaignId, id, body, true);
        return this.readSheetById(campaignId, id);
    }

    /**
     * Every character this player has had here, the one they play now first.
     *
     * The point of letting a character die: the sheet, the portrait and the
     * history of the one who did not make it stay readable to the person who
     * played them.
     */
    @Get(':campaignId/characters/me/all')
    @ApiOkResponse({ type: [CharacterSheetDto] })
    listOwn(@Req() request: AuthenticatedRequest): CharacterSheetDto[] {
        return characterRepository
            .listUserCharacters(request.webSession.discordUserId, request.campaignId!)
            .map((row) => toSheetDto(row as unknown as CharacterRow));
    }

    /**
     * Ends the character somebody was playing. A successor is created separately.
     *
     * Only for oneself, and deliberately without a master's guard: whether your
     * character died is not somebody else's call, and it spends nothing.
     */
    @Post(':campaignId/characters/me/succeed')
    @HttpCode(201)
    @ApiCreatedResponse({ type: CharacterSheetDto })
    @ApiBadRequestResponse({ description: 'previous_status must be DEAD or RETIRED.' })
    succeedOwn(
        @Req() request: AuthenticatedRequest,
        @Body() body: { previous_status?: string },
    ): CharacterSheetDto {
        assertMutationOrigin(request);
        const campaignId = request.campaignId!;
        const userId = request.webSession.discordUserId;
        const previous = body?.previous_status;
        if (previous !== 'DEAD' && previous !== 'RETIRED') {
            throw new BadRequestException('previous_status must be DEAD or RETIRED');
        }

        ensureMembership(campaignId, userId);
        this.assertPlayer(campaignId, userId);
        const id = characterRepository.succeedCharacter(userId, campaignId, previous);
        if (!id) throw new ConflictException('There is no active character to end');
        return this.readSheetById(campaignId, id);
    }

    /** Choosing the current character belongs to Party, and only to its owner. */
    @Post(':campaignId/characters/:shortId/activate')
    @ApiCreatedResponse({ type: CharacterSheetDto })
    @ApiConflictResponse({ description: 'The character is already the current one.' })
    activateOwn(
        @Req() request: AuthenticatedRequest,
        @Param('shortId') shortId: string,
    ): CharacterSheetDto {
        assertMutationOrigin(request);
        const campaignId = request.campaignId!;
        const userId = request.webSession.discordUserId;
        this.assertPlayer(campaignId, userId);
        const sheet = this.readSheet(campaignId, shortId);
        if (sheet.user_id !== userId) throw new ForbiddenException('Only the owner can choose their current character');
        // Dead and retired included: nothing is final in a fantasy game, death least of all.
        if (sheet.status === 'ACTIVE') throw new ConflictException('This character is already the current one');
        characterRepository.setCharacterStatus(sheet.id, campaignId, 'ACTIVE');
        return this.readSheet(campaignId, shortId);
    }

    @Get(':campaignId/characters/:shortId/sheet')
    @ApiOkResponse({ type: CharacterSheetDto })
    @ApiNotFoundResponse({ description: 'No such character in this campaign.' })
    getSheet(
        @Req() request: AuthenticatedRequest,
        @Param('shortId') shortId: string,
    ): CharacterSheetDto {
        return this.readSheet(request.campaignId!, shortId);
    }

    /** A master can fix anyone's sheet; everyone else only their own. */
    @Patch(':campaignId/characters/:shortId/sheet')
    @UseGuards(CampaignWriteGuard)
    @ApiOkResponse({ type: CharacterSheetDto })
    @ApiForbiddenResponse({ description: 'Only a master can edit another player sheet.' })
    @ApiNotFoundResponse({ description: 'No such character in this campaign.' })
    @ApiConflictResponse({ description: 'Another character at this table already has that name.' })
    async updateSheet(
        @Req() request: AuthenticatedRequest,
        @Param('shortId') shortId: string,
        @Body() body: CharacterSheetPatchDto,
    ): Promise<CharacterSheetDto> {
        assertMutationOrigin(request);
        const campaignId = request.campaignId!;
        const sheet = this.readSheet(campaignId, shortId);
        this.assertCanEdit(request, sheet.user_id);
        await this.applySheet(campaignId, sheet.id, body, true);
        return this.readSheet(campaignId, shortId);
    }

    /**
     * Corrects a status: a character brought back, or one whose end was recorded
     * wrong. Master's call, unlike retiring your own.
     */
    @Patch(':campaignId/characters/:shortId/status')
    @UseGuards(CampaignMasterGuard)
    @ApiOkResponse({ type: CharacterSheetDto })
    @ApiBadRequestResponse({ description: 'status must be ACTIVE, INACTIVE, RETIRED or DEAD.' })
    @ApiNotFoundResponse({ description: 'No such character in this campaign.' })
    setStatus(
        @Req() request: AuthenticatedRequest,
        @Param('shortId') shortId: string,
        @Body() body: { status?: string },
    ): CharacterSheetDto {
        assertMutationOrigin(request);
        const campaignId = request.campaignId!;
        const status = body?.status;
        if (status !== 'ACTIVE' && status !== 'INACTIVE' && status !== 'RETIRED' && status !== 'DEAD') {
            throw new BadRequestException('status must be ACTIVE, INACTIVE, RETIRED or DEAD');
        }
        const sheet = this.readSheet(campaignId, shortId);
        characterRepository.setCharacterStatus(sheet.id, campaignId, status);
        return this.readSheet(campaignId, shortId);
    }

    /**
     * Estimate for the regeneration: no call to the model.
     *
     * `NO_HISTORY` is the free fast path already present on `$bio`: with no
     * history events there is nothing to rewrite, so the provider is not invoked
     * and nothing is charged.
     */
    @Get(':campaignId/characters/:shortId/bio/estimate')
    @UseGuards(CampaignWriteGuard)
    @ApiOkResponse({ type: BioRegenEstimateDto })
    async estimateBio(
        @Req() request: AuthenticatedRequest,
        @Param('shortId') shortId: string,
    ): Promise<BioRegenEstimateDto> {
        const campaignId = request.campaignId!;
        const sheet = this.readSheet(campaignId, shortId);

        // Estimate: names the table's provider and model without building a
        // client. A table that has not put in its own keys yet must be able to
        // see what the action would cost it, not an error.
        const phase = phaseConfigFor('metadata', scopeForCampaign(campaignId));
        const willInvokeAi = this.hasUsableHistory(sheet.id);

        return {
            status: willInvokeAi ? 'READY' : 'NO_HISTORY',
            will_invoke_ai: willInvokeAi,
            provider: phase.provider,
            model: phase.model,
        };
    }

    /**
     * Starts a regeneration of the biography from the history, like `$bio reset`.
     *
     * **202 with a job id.** Until now this route had no lock of any kind, so a
     * double click was two paid rewrites of the same biography; the register
     * gives it one, and the rewrite no longer depends on the browser waiting for
     * it.
     */
    @Post(':campaignId/characters/:shortId/bio')
    @HttpCode(202)
    @UseGuards(CampaignWriteGuard)
    @ApiAcceptedResponse({ type: BioRegenStartDto })
    @ApiForbiddenResponse({ description: 'You must be part of this campaign to spend on it.' })
    @ApiNotFoundResponse({ description: 'No such character in this campaign.' })
    @ApiConflictResponse({ description: 'This biography is already being rewritten.' })
    regenerateBio(
        @Req() request: AuthenticatedRequest,
        @Param('shortId') shortId: string,
    ): BioRegenStartDto {
        assertMutationOrigin(request);
        const campaignId = request.campaignId!;
        const sheet = this.readSheet(campaignId, shortId);
        this.assertCanEdit(request, sheet.user_id);
        if (sheet.description_is_manual) {
            throw new ConflictException('Release the hand-written biography before regenerating it');
        }

        // Free fast path: with no history there is nothing to rewrite, so no job
        // is created and nothing is spent.
        if (!this.hasUsableHistory(sheet.id)) {
            return { job_id: null, invoked_ai: false };
        }

        const { jobId } = this.bios.enqueue(request, sheet.id, sheet.character_name);
        return { job_id: jobId, invoked_ai: true };
    }

    /**
     * With no history events carrying text, `generateBio` has no raw material:
     * the same condition that avoids the AI call on `$bio reset`.
     */
    private hasUsableHistory(characterId: number): boolean {
        return Boolean(db.prepare(`
            SELECT 1 FROM character_history
            WHERE character_id = ? AND trim(COALESCE(description, '')) <> '' LIMIT 1
        `).get(characterId));
    }

    private assertCanEdit(request: AuthenticatedRequest, targetUserId: string): void {
        const actorUserId = request.webSession.discordUserId;
        if (actorUserId === targetUserId) return;
        if (getCampaignRole(request.campaignId!, actorUserId) === 'MASTER') return;
        throw new ForbiddenException('Only a master can edit another player sheet');
    }

    private async applySheet(
        campaignId: number,
        characterId: number,
        body: CharacterSheetPatchDto,
        isManual: boolean,
    ): Promise<void> {
        let touched = false;
        /*
         * The name before the edit, because everything a character owns is keyed on it.
         *
         * `assertNameFree` a few lines down says so itself: history, alignment and the RAG
         * card all hang off the name, and until now a rename moved the row and left all
         * three behind. A player character is the family with the least holding it together
         * — its card is found by `associated_npcs LIKE '%name%'` and by nothing else.
         */
        const before = db.prepare('SELECT id, character_name, short_id FROM characters WHERE id = ?')
            .get(characterId) as Record<string, unknown> | undefined;

        if (body?.character_name !== undefined) {
            const name = parseText(body.character_name, 'character_name', NAME_MAX_CHARS);
            this.assertNameFree(campaignId, characterId, name);
            characterRepository.updateCharacterField(characterId, 'character_name', name, isManual);
            touched = true;
        }
        if (body?.race !== undefined) {
            characterRepository.updateCharacterField(
                characterId, 'race', parseOptionalText(body.race, 'race', NAME_MAX_CHARS), isManual,
            );
            touched = true;
        }
        if (body?.class !== undefined) {
            characterRepository.updateCharacterField(
                characterId, 'class', parseOptionalText(body.class, 'class', NAME_MAX_CHARS), isManual,
            );
            touched = true;
        }
        if (body?.description !== undefined) {
            const description = parseOptionalText(body.description, 'description', DESCRIPTION_MAX_CHARS);
            characterRepository.updateCharacterField(characterId, 'description', description, isManual);
            // `updateCharacterField` claims the prose whenever a human writes, which used to
            // mean that correcting a sheet took it away from the AI for good and said nothing.
            // The person saving decides, and the default is that the model keeps it.
            setDescriptionOwnership('characters', characterId, body.description_is_manual === true, description);
            touched = true;
        } else if (body?.description_is_manual !== undefined) {
            const current = db.prepare('SELECT description FROM characters WHERE id = ?')
                .get(characterId) as { description: string | null } | undefined;
            setDescriptionOwnership('characters', characterId, body.description_is_manual === true, current?.description ?? '');
            touched = true;
        }
        if (!touched) throw new BadRequestException('No character field to update');

        const after = db.prepare('SELECT id, character_name, short_id FROM characters WHERE id = ?')
            .get(characterId) as Record<string, unknown> | undefined;
        if (before && after) {
            // Never fails the edit: the sheet is already saved, and a provider that cannot
            // embed must not turn a saved change into an error the player sees.
            await renameEntityCascade(campaignId, 'characters', before as never, after as never)
                .catch((error: unknown) => console.warn('[Characters] cascata rinomina non riuscita:', error));
        }
    }

    /**
     * No two characters at one table under one name.
     *
     * `character_history`, the alignment and the RAG cards are all keyed on the
     * name, so a namesake would not merely be confusing — the two would share one
     * past. Checked here rather than by a unique index, which would refuse to
     * migrate a database that already holds a pair.
     */
    private assertNameFree(campaignId: number, characterId: number, name: string): void {
        const taken = characterRepository.findCharacterByName(campaignId, name);
        if (taken && taken.id !== characterId) {
            throw new ConflictException('Another character at this table already has that name');
        }
    }

    /** By the row, for the two routes that have just created or succeeded one. */
    private readSheetById(campaignId: number, characterId: number): CharacterSheetDto {
        const row = db.prepare(`
            SELECT id, short_id, user_id, status, retired_at, character_name, race, class, description,
                   is_manual, manual_description
            FROM characters WHERE campaign_id = ? AND id = ?
        `).get(campaignId, characterId) as CharacterRow | undefined;
        if (!row) throw new NotFoundException('No such character in this campaign');
        return toSheetDto(row);
    }

    /** By the public id, which is what every addressed route carries. */
    private readSheet(campaignId: number, shortId: string): CharacterSheetDto {
        const row = characterRepository.getCharacterByShortId(campaignId, shortId);
        if (!row) throw new NotFoundException('No such character in this campaign');
        return toSheetDto(row as unknown as CharacterRow);
    }

    private assertPlayer(campaignId: number, userId: string): void {
        if (getCampaignRole(campaignId, userId) === 'MASTER') {
            throw new ConflictException('The DM cannot own characters in this campaign');
        }
    }
}

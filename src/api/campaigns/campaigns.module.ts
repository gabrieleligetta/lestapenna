import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CampaignsController } from './campaigns.controller';
import { CampaignSessionsController } from './campaignSessions.controller';
import { PartyController } from './party.controller';
import { CampaignAccessGuard } from './campaignAccess.guard';
import { CampaignWriteGuard } from './campaignWrite.guard';
import { EntityMediaController } from './entityMedia.controller';
import { EntityMediaService } from './entityMedia.service';
import { ImageGenerationService } from './imageGeneration.service';
import { ScenesService } from './scenes.service';
import { ScenesController } from './scenes.controller';
import { EntityProfileService } from './entityProfile.service';
import { ReferenceImagesService } from './referenceImages.service';
import { CampaignCoverService } from './campaignCover.service';
import { MergeService } from './merge/merge.service';
import { EntityCrudController } from './crud/entity-crud.controller';
import { EntityCrudService } from './crud/entity-crud.service';
import { AskController } from './ask/ask.controller';
import { AskService } from './ask/ask.service';
import { CampaignTableController } from './table.controller';
import { CampaignMasterGuard } from './campaignMaster.guard';
import { CharactersController } from './characters.controller';
import { CharacterBioService } from './characterBio.service';
import { QuestAuditService } from './questAudit.service';
import { FactionRebuildService } from './factionRebuild.service';
import { FactionRebuildController } from './factionRebuild.controller';
import { AiJobsController } from './aiJobs.controller';
import { MyAiJobsController } from './myAiJobs.controller';
import { AiJobsService } from './aiJobs.service';
import { AiJobRunnerProvider } from '../aiJobs/aiJobRunner.provider';
import { EmbeddingReindexService } from '../aiSettings/embeddingReindex.service';
import { RagSweepService } from './ragSweep.service';

@Module({
    imports: [AuthModule],
    // CampaignsController stays first: its specific routes
    // (`:campaignId/npcs/:shortId`) are evaluated before the CRUD's
    // parametric ones (`:campaignId/:entityType/:shortId`).
    // For the same reason AskController precedes the CRUD: `:campaignId/ask/...`
    // would otherwise be read as `:entityType = 'ask'`.
    controllers: [
        CampaignsController,
        CampaignSessionsController,
        FactionRebuildController,
        PartyController,
        EntityMediaController,
        AskController,
        // Before the CRUD controller, whose `:campaignId/:entityType/:shortId`
        // would otherwise read `ai-jobs` as a kind of entity — the same reason
        // AskController sits where it does.
        AiJobsController,
        MyAiJobsController,
        // Same reason: `:campaignId/scenes` must not be read as an entity type.
        ScenesController,
        CampaignTableController,
        CharactersController,
        EntityCrudController,
    ],
    providers: [
        CampaignAccessGuard,
        CampaignWriteGuard,
        CampaignMasterGuard,
        EntityMediaService,
        ImageGenerationService,
        ScenesService,
        EntityProfileService,
        ReferenceImagesService,
        CampaignCoverService,
        MergeService,
        EntityCrudService,
        AskService,
        AiJobsService,
        QuestAuditService,
        FactionRebuildService,
        CharacterBioService,
        EmbeddingReindexService,
        RagSweepService,
        AiJobRunnerProvider,
    ],
    exports: [EntityMediaService, MergeService, EmbeddingReindexService, RagSweepService],
})
export class CampaignsModule {}

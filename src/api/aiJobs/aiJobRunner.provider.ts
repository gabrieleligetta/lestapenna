import { Injectable, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { AiJobRunner } from '../../services/aiJobs/runner';
import { registerAiJobSweeper } from '../../services/aiJobs/janitor';
import { ImageGenerationService } from '../campaigns/imageGeneration.service';
import { ScenesService } from '../campaigns/scenes.service';
import { EntityProfileService } from '../campaigns/entityProfile.service';
import { QuestAuditService } from '../campaigns/questAudit.service';
import { FactionRebuildService } from '../campaigns/factionRebuild.service';
import { CharacterBioService } from '../campaigns/characterBio.service';
import { AskService } from '../campaigns/ask/ask.service';
import { EmbeddingReindexService } from '../aiSettings/embeddingReindex.service';
import { RagSweepService } from '../campaigns/ragSweep.service';

/**
 * The runner, wired to the services that know how to do each kind of work.
 *
 * The handler map is typed `Record<AiJobKind, …>` on purpose: adding a kind to
 * the register without teaching anybody to run it does not compile. That is the
 * exhaustiveness a registry of dynamically registered plugins would have thrown
 * away, for four kinds and no benefit.
 *
 * It lives on the Nest lifecycle rather than in the Discord `ready` handler,
 * where the audio workers start: this work is asked for over HTTP and must run
 * whether or not a chat gateway ever connects — and the API-only preview has no
 * Discord client at all.
 */
@Injectable()
export class AiJobRunnerProvider implements OnApplicationBootstrap, OnApplicationShutdown {
    private readonly runner: AiJobRunner;

    constructor(
        images: ImageGenerationService,
        profiles: EntityProfileService,
        quests: QuestAuditService,
        factions: FactionRebuildService,
        bios: CharacterBioService,
        scenes: ScenesService,
        ask: AskService,
        reindex: EmbeddingReindexService,
        ragSweep: RagSweepService,
    ) {
        this.runner = new AiJobRunner({
            'image': images,
            'scene': scenes,
            'appearance': profiles,
            'quest-audit': quests,
            'faction-rebuild': factions,
            'character-bio': bios,
            'ask': ask,
            'embedding-reindex': reindex,
            'rag-sweep': ragSweep,
        });
    }

    onApplicationBootstrap(): void {
        this.runner.start();
        registerAiJobSweeper();
    }

    onApplicationShutdown(): void {
        this.runner.stop();
    }

    /** For the tests, which drive the runner rather than waiting on a timer. */
    get instance(): AiJobRunner {
        return this.runner;
    }
}

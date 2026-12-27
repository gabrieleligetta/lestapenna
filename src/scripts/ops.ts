/**
 * The operator's tools, off Discord.
 *
 * These were commands, and for a while they were commands that did nothing:
 * eleven of them answered with a link to a web app that has none of these
 * functions. So this is not a move, it is the first time since they were
 * disabled that rebuilding a campaign or erasing a server is reachable again.
 *
 * One file with verbs rather than a file per verb: they share the same
 * arguments, the same way of naming a session, and the same report. Thirteen
 * scripts would have been thirteen copies of that.
 *
 * **Authorisation is the shell.** A command checked `isGuildOperator`; a script
 * runs on the server, where being able to run it *is* the permission. That is
 * why the destructive verbs still want `--apply`: the guard that remains is
 * having to type it.
 *
 *   npm run ops -- <verb> [--session ID] [--campaign N] [--guild ID] [--apply]
 *
 * In production the compiled variant, since the image carries no `src/`:
 *   docker compose -f docker-compose.prod.yml exec dnd-bot \
 *     node dist/scripts/ops.js <verb> ...
 */

import 'dotenv/config';
import {
    db,
    getCampaigns,
    getAvailableSessions,
    sessionRepository,
} from '../db';
import { PipelineService } from '../publisher/services/PipelineService';
import { IngestionService } from '../publisher/services/IngestionService';
import { eraseCampaignData, eraseGuildData } from '../services/dataErasure';
import { removeSessionJobs } from '../services/queue';

interface Args {
    verb: string;
    session?: string;
    campaign?: number;
    guild?: string;
    apply: boolean;
    force: boolean;
}

export function parseArgs(argv: string[]): Args {
    const value = (flag: string): string | undefined => {
        const index = argv.indexOf(flag);
        return index >= 0 ? argv[index + 1] : undefined;
    };
    const campaign = value('--campaign');
    return {
        verb: argv[0] ?? '',
        session: value('--session'),
        campaign: campaign ? Number(campaign) : undefined,
        guild: value('--guild'),
        apply: argv.includes('--apply'),
        force: argv.includes('--force'),
    };
}

function required<T>(value: T | undefined, flag: string): T {
    if (value === undefined || value === null || value === '') {
        throw new Error(`Manca ${flag}.`);
    }
    return value;
}

/** The campaign a session belongs to, refusing to guess when it has none. */
function campaignOf(sessionId: string): number {
    const campaignId = sessionRepository.getSessionCampaignId(sessionId);
    if (!campaignId) throw new Error(`La sessione ${sessionId} non appartiene a nessuna campagna.`);
    return campaignId;
}

/**
 * Regenerates a session's summary and files everything it produced.
 *
 * Nothing is published to Discord and no email goes out: a script run by hand
 * on the server must not put a message in front of a table that did not ask
 * for it. Publishing stays where it belongs, in the pipeline.
 */
async function rebuildSession(sessionId: string, force: boolean): Promise<void> {
    const campaignId = campaignOf(sessionId);
    const pipeline = new PipelineService();
    const ingestion = new IngestionService();

    console.log(`  · riassunto${force ? ' (rigenerazione forzata)' : ''}…`);
    const result = await pipeline.generateSessionSummary(sessionId, campaignId, 'DM', { forceRegeneration: force });

    console.log('  · indicizzazione…');
    await ingestion.ingestSummary(sessionId, result);

    console.log('  · entità ed eventi…');
    await ingestion.processBatchEvents(campaignId, sessionId, result, undefined, true);
}

export const VERBS: Record<string, (args: Args) => Promise<void>> = {
    /** Every table this instance knows, so the other verbs can be aimed. */
    async list() {
        const rows = db.prepare(
            'SELECT guild_id, COUNT(*) AS campaigns FROM campaigns GROUP BY guild_id',
        ).all() as { guild_id: string; campaigns: number }[];
        for (const row of rows) {
            console.log(`\n▸ ${row.guild_id} — ${row.campaigns} campagne`);
            for (const campaign of getCampaigns(row.guild_id)) {
                const sessions = getAvailableSessions(row.guild_id, campaign.id, 0);
                console.log(`   #${campaign.id} ${campaign.name} — ${sessions.length} sessioni`);
            }
        }
        if (rows.length === 0) console.log('Nessuna campagna.');
    },

    /** Writes the pending AI extractions into the entity tables. */
    async sync(args) {
        const campaignId = required(args.campaign, '--campaign');
        const sync = await import('../bard/sync');
        const passes: [string, (id: number) => Promise<unknown>][] = [
            ['PNG', sync.syncAllDirtyNpcs],
            ['luoghi', sync.syncAllDirtyAtlas],
            ['cronologia', sync.syncAllDirtyTimeline],
            ['personaggi', sync.syncAllDirtyCharacters],
            ['bestiario', sync.syncAllDirtyBestiary],
            ['inventario', sync.syncAllDirtyInventory],
            ['missioni', sync.syncAllDirtyQuests],
            ['fazioni', sync.syncAllDirtyFactions],
            ['artefatti', sync.syncAllDirtyArtifacts],
        ];
        for (const [label, run] of passes) {
            process.stdout.write(`  · ${label}… `);
            await run(campaignId);
            console.log('fatto');
        }
    },

    /** One session, summarised and filed again. */
    async reprocess(args) {
        const sessionId = required(args.session, '--session');
        console.log(`▸ ${sessionId}`);
        await rebuildSession(sessionId, args.force);
    },

    /** Every session of a campaign, oldest first, one failure not stopping the rest. */
    async rebuild(args) {
        const campaignId = required(args.campaign, '--campaign');
        const campaign = db.prepare('SELECT guild_id, name FROM campaigns WHERE id = ?')
            .get(campaignId) as { guild_id: string; name: string } | undefined;
        if (!campaign) throw new Error(`Nessuna campagna #${campaignId}.`);

        const sessions = getAvailableSessions(campaign.guild_id, campaignId, 0)
            .slice()
            .reverse();
        console.log(`${campaign.name}: ${sessions.length} sessioni`);
        if (!args.apply) {
            console.log('Prova a vuoto. Aggiungi --apply per ricostruirle davvero.');
            return;
        }

        const failures: string[] = [];
        for (const session of sessions) {
            console.log(`\n▸ ${session.session_id}`);
            try {
                await rebuildSession(session.session_id, true);
            } catch (error) {
                console.error(`  ✗ ${(error as Error).message}`);
                failures.push(`${session.session_id}: ${(error as Error).message}`);
            }
        }
        console.log(`\n${sessions.length - failures.length}/${sessions.length} ricostruite.`);
        for (const failure of failures) console.log(`  ✗ ${failure}`);
    },

    /** Puts a stuck session back on the queue, from the audio it already has. */
    async 'reset-session'(args) {
        const sessionId = required(args.session, '--session');
        const removed = await removeSessionJobs(sessionId);
        console.log(`Job rimossi dalla coda: ${removed}`);
        if (!args.apply) {
            console.log('Prova a vuoto. Aggiungi --apply per rimetterla in lavorazione.');
            return;
        }
        const { enqueueSessionProcessing } = await import('../services/sessionProcessing');
        const guildId = db.prepare('SELECT guild_id FROM sessions WHERE session_id = ?')
            .get(sessionId) as { guild_id: string } | undefined;
        await enqueueSessionProcessing(sessionId, required(guildId?.guild_id, 'il server della sessione'), undefined);
        console.log('Rimessa in lavorazione.');
    },

    /** Erases one campaign. Irreversible. */
    async 'delete-campaign'(args) {
        const campaignId = required(args.campaign, '--campaign');
        const campaign = db.prepare('SELECT name FROM campaigns WHERE id = ?')
            .get(campaignId) as { name: string } | undefined;
        if (!campaign) throw new Error(`Nessuna campagna #${campaignId}.`);
        if (!args.apply) {
            console.log(`Cancellerebbe «${campaign.name}» e tutto ciò che le appartiene.`);
            console.log('Aggiungi --apply per farlo davvero. Non si torna indietro.');
            return;
        }
        const result = await eraseCampaignData(campaignId);
        console.log(JSON.stringify(result, null, 2));
    },

    /**
     * What the database is made of, by bytes and by rows.
     *
     * The measurement that decides whether anything here is worth changing, and
     * the one that says whether a change worked: `dbstat` is the only honest
     * answer to «where did 56 MB go», and running it by hand over SSH is how it
     * got done the first time.
     */
    async 'db-census'() {
        const pageSize = db.pragma('page_size', { simple: true }) as number;
        const pageCount = db.pragma('page_count', { simple: true }) as number;
        const freelist = db.pragma('freelist_count', { simple: true }) as number;
        console.log(`file: ${(pageSize * pageCount / 1048576).toFixed(1)} MB`
            + ` · pagine libere: ${freelist} (${(freelist * pageSize / 1048576).toFixed(1)} MB da recuperare)`);

        let sizes: Array<{ name: string; bytes: number }>;
        try {
            sizes = db.prepare(
                'SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY bytes DESC',
            ).all() as Array<{ name: string; bytes: number }>;
        } catch (error) {
            // Compiled without SQLITE_ENABLE_DBSTAT_VTAB: the row counts below
            // are still worth having, so this is a missing column and not a
            // missing verb.
            console.log(`(dbstat non disponibile: ${(error as Error).message})`);
            sizes = [];
        }

        console.log('\nnome                                MB     righe');
        for (const entry of sizes.slice(0, 20)) {
            let rows = '';
            try {
                rows = String((db.prepare(`SELECT COUNT(*) AS n FROM "${entry.name}"`).get() as { n: number }).n);
            } catch { rows = '—'; } // an index, not a table
            console.log(entry.name.padEnd(32), (entry.bytes / 1048576).toFixed(2).padStart(7), rows.padStart(9));
        }
    },

    /**
     * Gives back the pages that dropped columns and cleared rows left behind.
     *
     * Manual and deliberate, never a nightly job: `VACUUM` rewrites the whole
     * file, which means it holds a write lock for the duration and makes
     * Litestream replicate the database from scratch. It is the right thing
     * after a migration and the wrong thing at 4am every night.
     */
    async vacuum(args) {
        const pageSize = db.pragma('page_size', { simple: true }) as number;
        const before = (db.pragma('page_count', { simple: true }) as number) * pageSize;
        const reclaimable = (db.pragma('freelist_count', { simple: true }) as number) * pageSize;

        if (!args.apply) {
            console.log(`Il file è ${(before / 1048576).toFixed(1)} MB, di cui`
                + ` ${(reclaimable / 1048576).toFixed(1)} MB in pagine libere.`);
            console.log('Aggiungi --apply per compattarlo: blocca il database e fa ripartire la replica da zero.');
            return;
        }

        console.time('vacuum');
        db.exec('VACUUM');
        console.timeEnd('vacuum');
        const after = (db.pragma('page_count', { simple: true }) as number) * pageSize;
        console.log(`${(before / 1048576).toFixed(1)} MB → ${(after / 1048576).toFixed(1)} MB`
            + ` (${((before - after) / 1048576).toFixed(1)} MB restituiti).`);
    },

    /** Erases everything of one server. Irreversible. */
    async 'erase-server'(args) {
        const guildId = required(args.guild, '--guild');
        if (!args.apply) {
            console.log(`Cancellerebbe ogni dato del server ${guildId}: campagne, sessioni, entità, file.`);
            console.log('Aggiungi --apply per farlo davvero. Non si torna indietro.');
            return;
        }
        const result = await eraseGuildData(guildId);
        console.log(JSON.stringify(result, null, 2));
    },
};

async function main(): Promise<void> {
    const args = parseArgs(process.argv.slice(2));
    const run = VERBS[args.verb];
    if (!run) {
        console.log('Verbi disponibili:');
        for (const verb of Object.keys(VERBS)) console.log(`  ${verb}`);
        console.log('\nOpzioni: --session ID · --campaign N · --guild ID · --apply · --force');
        process.exitCode = 1;
        return;
    }
    await run(args);
}

// Only when run, never when a test imports the verbs.
if (require.main === module) {
    main()
        .then(() => process.exit(0))
        .catch(error => {
            console.error(`✗ ${(error as Error).message}`);
            process.exit(1);
        });
}

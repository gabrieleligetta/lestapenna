import { Client, ActivityType } from 'discord.js';
import { firstWritableChannel } from '../utils/discordHelper';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID as uuidv4 } from 'crypto';
import { monitor, startMemoryMonitor } from '../monitor';
import { startJanitor } from '../services/janitor';
import { startModelCatalogRefresh } from '../services/modelCatalogRefresh';
import { startRagSweepScheduler } from '../services/ragSweepScheduler';
import { startWorker } from '../workers';
import { startFinalizationWorker } from '../services/sessionFinalization';
import { processRunsWorkers } from '../services/processRole';
import {
    createSession,
    addRecording,
    getRecording,
    findSessionByTimestamp,
    getCampaigns,
    isTombstoned,
    getCampaignById,
    getCampaignLocationById,
    getSessionCampaignId,
    createCampaign,
    getUnprocessedRecordings,
    resetUnfinishedRecordings,
    getAvailableSessions,
    db,
    getGuildConfig
} from '../db';

import { sessionPhaseManager } from '../services/SessionPhaseManager';
import { config } from '../config';
import { deleteActiveSession, resetRecordingState } from '../state/sessionState';
import { sendLanguageSelectThenWelcome, markGuildAsWelcomed, hasBeenWelcomed } from './guildJoin';
import { enqueueSessionFinalization, enqueueSessionProcessing } from '../services/sessionProcessing';
import { startOperationalAlerts } from '../services/operationalHealth';
import { startResourceIncidentNotifier } from '../services/resourceIncidentNotifier';
import { startParkedWorkResume } from '../services/parkedWorkResume';
import { startResourceChangeWorker } from '../services/resourceChangeWorker';
import { isRawSegmentKey } from '../services/segmentSink';
import { guildAccess, isGuildServed } from '../utils/guildAccess';

// Note: recoverOrphanedFiles and processOrphanedSessionsSequentially were local. Moving here.

export function registerReadyHandler(client: Client) {
    client.once('ready', async () => {
        console.log(`✅ Bot online: ${client.user?.tag}`);

        // Same purpose as every other bot's "Listening to Spotify" line: point
        // at the site from a spot people actually look. Custom activity text is
        // never clickable for a bot account — that hover-link is a platform
        // integration, not something a bot token can opt into.
        client.user?.setActivity('lestapenna.quest', { type: ActivityType.Watching });

        // Log DEV_GUILD_ID / IGNORE_GUILD_IDS status
        if (config.discord.devGuildId) {
            console.log(`🔧 [DEV MODE] Rispondo solo al server: ${config.discord.devGuildId}`);
        } else if (config.discord.ignoreGuildIds.length > 0) {
            console.log(`🌐 [PROD MODE] Rispondo a tutti i server, ignoro: ${config.discord.ignoreGuildIds.join(', ')}`);
        } else {
            console.log(`🌐 [PROD MODE] Rispondo a tutti i server`);
        }
        const unauthorised = client.guilds.cache.filter(guild => guildAccess(guild.id) === 'unauthorised');
        if (unauthorised.size > 0) {
            console.log(`🔒 [Accesso] Non autorizzati (ALLOWED_GUILD_IDS): ${[...unauthorised.keys()].join(', ')}`);
        }

        // No storage check at boot any more. It used to sum every bucket in the
        // operator's tenancy against Oracle's free tier, which after BYOB is
        // neither our storage nor our number: each table's usage is counted on
        // its own bucket, shown on its own settings page, and acted on by its
        // own janitor.

        // 📊 Print last 5 sessions table
        printRecentSessions();

        if (processRunsWorkers()) {
            startWorker();
            startResourceChangeWorker();
        }
        startFinalizationWorker(client);

        // execFile rather than exec: the argument is fixed here, but `exec`
        // opens a shell for every call and there is no reason to keep one around.
        execFile('df', ['-h', '/dev/shm'], (error, stdout) => {
            if (error) {
                console.warn(`⚠️ [System] Impossibile verificare /dev/shm: ${error.message}`);
                return;
            }
            const lines = stdout.trim().split('\n');
            const info = lines.length > 1 ? lines[1] : lines[0];
            console.log(`✅ [System] RAM Disk Check: ${info.replace(/\s+/g, ' ')}`);
        });

        monitor.startIdleMonitoring();
        startMemoryMonitor();
        startOperationalAlerts(client);
        startResourceIncidentNotifier(client);
        startParkedWorkResume(client);
        startJanitor(client);
        startModelCatalogRefresh();
        // Entities go dirty from the web, from Discord and from the AI between sessions, and
        // until now only the end of an ingestion ever cleared them: «somebody will run the
        // sync» had stopped being true years ago. This only queues the work — it runs as a
        // job like every other paid one, so its cost is visible where the others are.
        startRagSweepScheduler();

        // Any slot belonged to the process that just died. Clear admission
        // state before accepting commands; incomplete sessions are recovered
        // independently through their durable processing jobs.
        await resetRecordingState();

        // 🆕 PHASE-BASED RECOVERY: Check for sessions interrupted by crash
        await recoverIncompleteSessions();

        const recoveredSessionIds = await recoverOrphanedFiles();

        console.log('🔍 Controllo lavori interrotti nel database...');
        const orphanJobs = getUnprocessedRecordings();
        const orphanSessionIds = orphanJobs.map(job => job.session_id);

        // Merge recovered sessions and database orphans
        const allPendingSessions = [...new Set([...recoveredSessionIds, ...orphanSessionIds])];

        // A restart must not wake a session that is at rest on purpose — one
        // already DONE, or one given up waiting for a repair. The rule lives in
        // the phase manager, beside the other recovery rules.
        const pendingSessions = allPendingSessions.filter(sessionId => {
            if (sessionPhaseManager.resumesAtBoot(sessionId)) return true;
            console.warn(
                `[Recovery] ${sessionId} is not re-queued at boot (DONE, or given up waiting for a repair). `
                + 'Recovered fragments are registered and archived; $rebuild or a resume folds them in.',
            );
            return false;
        });

        if (pendingSessions.length > 0) {
            console.log(`📦 Trovati ${pendingSessions.length} sessioni pendenti (Recovered + DB Orphans).`);
            await enqueueOrphanedSessions(pendingSessions);
        } else {
            console.log('✅ Nessun lavoro in sospeso trovato.');
        }

        // 🆕 Notify unconfigured servers
        await notifyUnconfiguredGuilds(client);
    });
}

/**
 * Send welcome message to all guilds that haven't configured cmd_channel_id yet
 */
async function notifyUnconfiguredGuilds(client: Client): Promise<void> {
    const guilds = client.guilds.cache;
    let notifiedCount = 0;

    for (const [guildId, guild] of guilds) {
        if (!isGuildServed(guildId)) continue;

        const cmdChannelId = getGuildConfig(guildId, 'cmd_channel_id');

        if (!cmdChannelId) {
            // Check debounce to prevent duplicate messages
            if (hasBeenWelcomed(guildId)) {
                console.log(`[Setup] Server "${guild.name}" già notificato di recente, skip.`);
                continue;
            }

            // Server not configured - send welcome message
            const targetChannel = firstWritableChannel(guild, client);

            if (targetChannel) {
                try {
                    markGuildAsWelcomed(guildId);
                    // Fire-and-forget: the language select waits up to 15 min per guild,
                    // and must not serialize the bootstrap loop.
                    sendLanguageSelectThenWelcome(targetChannel, guild)
                        .catch(e => console.warn(`[Setup] ⚠️ Onboarding fallito per "${guild.name}":`, e));
                    console.log(`[Setup] 📨 Onboarding (select lingua) avviato per "${guild.name}" (#${targetChannel.name})`);
                    notifiedCount++;
                } catch (e) {
                    console.warn(`[Setup] ⚠️ Impossibile inviare messaggio a "${guild.name}":`, e);
                }
            } else {
                console.warn(`[Setup] ⚠️ Nessun canale disponibile per "${guild.name}"`);
            }
        }
    }

    if (notifiedCount > 0) {
        console.log(`[Setup] 📋 ${notifiedCount} server non configurati notificati.`);
    } else {
        console.log('[Setup] ✅ Tutti i server sono configurati.');
    }
}

/**
 * 📊 Print last 5 sessions table at startup
 */
function printRecentSessions(): void {
    try {
        const sessions = getAvailableSessions(undefined, undefined, 5);

        if (sessions.length === 0) {
            console.log('\n📋 Nessuna sessione registrata nel database.\n');
            return;
        }

        console.log('\n┌─────────────────────────────────────────────────────────────────────────────────────────────────┐');
        console.log('│                                            📜 ULTIME 5 SESSIONI                                             │');
        console.log('├──────┬──────────────────────────────────────┬───────────────────┬─────────────────┬─────────────────┤');
        console.log('│  #   │ Session ID                           │ Data/Ora          │ Campagna        │ Stato           │');
        console.log('├──────┼──────────────────────────────────────┼───────────────────┼─────────────────┼─────────────────┤');

        // Reverse so most recent is at bottom
        const reversed = [...sessions].reverse();
        for (const s of reversed) {
            const num = s.session_number ? String(s.session_number).padStart(4, ' ') : '  - ';
            const id = s.session_id.padEnd(36, ' ');
            const dateTime = s.start_time
                ? new Date(s.start_time).toLocaleString('it-IT', {
                    day: '2-digit',
                    month: '2-digit',
                    year: '2-digit',
                    hour: '2-digit',
                    minute: '2-digit',
                    timeZone: 'Europe/Rome'
                })
                : '       -       ';
            const campaign = (s.campaign_name || '-').substring(0, 15).padEnd(15, ' ');

            // Get processing phase (for old sessions without phase tracking, infer DONE if they have processed recordings)
            const phaseInfo = sessionPhaseManager.getPhase(s.session_id);
            let phase = phaseInfo?.phase || null;

            // Sessions returned by getAvailableSessions have PROCESSED recordings, so if phase is IDLE or null, they're actually DONE
            if (!phase || phase === 'IDLE') {
                phase = 'DONE';
            }
            const phaseDisplay = phase.substring(0, 15).padEnd(15, ' ');

            console.log(`│ ${num} │ ${id} │ ${dateTime.padEnd(17, ' ')} │ ${campaign} │ ${phaseDisplay} │`);
        }

        console.log('└──────┴──────────────────────────────────────┴───────────────────┴─────────────────┴─────────────────┘\n');
    } catch (e) {
        console.warn('[Startup] ⚠️ Impossibile caricare sessioni recenti:', e);
    }
}

/**
 * 🆕 Phase-based recovery for sessions interrupted mid-processing
 */
async function recoverIncompleteSessions(): Promise<void> {
    console.log('🔍 Controllo sessioni interrotte per fase di processing...');

    const incompleteSessions = sessionPhaseManager.getIncompleteSessions();

    if (incompleteSessions.length === 0) {
        console.log('✅ Nessuna sessione interrotta trovata.');
        return;
    }

    console.log(`⚠️ Trovate ${incompleteSessions.length} sessioni interrotte:`);

    for (const session of incompleteSessions) {
        const { sessionId, phase, guildId } = session;
        const recoveryPhase = sessionPhaseManager.getRecoveryStartPhase(sessionId, phase);

        console.log(`[Recovery] 🔄 Sessione ${sessionId} interrotta in fase: ${phase}`);

        if (!recoveryPhase) {
            console.log(`[Recovery] ⏩ Fase ${phase} non recuperabile, skip.`);
            continue;
        }

        if (!guildId) {
            console.warn(`[Recovery] ⚠️ Sessione ${sessionId} senza Guild ID associato.`);
            continue;
        }

        const channelId = getGuildConfig(guildId, 'summary_channel_id')
            || getGuildConfig(guildId, 'cmd_channel_id')
            || undefined;
        if (recoveryPhase === 'TRANSCRIBING') {
            // A process restart permanently ended any live Discord capture.
            // Remove its per-guild Redis marker as well as the global capacity
            // slot, otherwise `$listen` would keep reporting a zombie session.
            if (phase === 'RECORDING') await deleteActiveSession(guildId);
            resetUnfinishedRecordings(sessionId);
            await enqueueSessionProcessing(sessionId, guildId, channelId);
        } else {
            await enqueueSessionFinalization(sessionId, guildId, channelId);
        }
        console.warn(`[Recovery] Sessione ${sessionId} riaccodata da ${recoveryPhase}.`);
    }
}


async function recoverOrphanedFiles(): Promise<string[]> {
    const recordingsDir = config.paths.recordingsDir;

    if (!fs.existsSync(recordingsDir)) return [];

    const files = fs.readdirSync(recordingsDir);
    const audioFiles = files.filter(isRawSegmentKey);

    if (audioFiles.length === 0) return [];

    console.log(`🔍 Scansione file orfani in corso (${audioFiles.length} file trovati)...`);
    let recoveredCount = 0;
    const affectedSessionIds = new Set<string>();

    for (const file of audioFiles) {
        const filePath = path.join(recordingsDir, file);
        const match = file.match(/^(.+)-(\d+)\.(?:ogg|flac|mp3|pcm)$/i);
        if (!match) continue;

        const userId = match[1];
        const timestamp = parseInt(match[2]);

        const existing = getRecording(file);
        if (existing) continue;

        /*
         * Thrown away on purpose: leave it thrown away.
         *
         * A deleted fragment keeps its local copy — the delete removes the row and the
         * archived audio, not the file the bot recorded — so without this the scan finds
         * it, cannot see a row, and recovers it back into the session it was removed
         * from. Measured on a real table: 78 fragments marked as hallucinations, emptied
         * from the bin, standing in the transcript again after the next restart. The
         * local copy goes now, so the question is not asked a third time.
         */
        if (isTombstoned(file)) {
            console.log(`🪦 ${file}: cancellato di proposito, non lo recupero.`);
            try { fs.unlinkSync(filePath); } catch { }
            continue;
        }

        if (Date.now() - timestamp < 300000) continue;

        console.log(`🩹 Trovato file orfano: ${file}. Tento recupero...`);

        let sessionId = findSessionByTimestamp(timestamp);

        if (!sessionId) {
            // FIX: Ensure valid campaign ID for emergency session
            const recoveryGuildId = 'recovery_guild'; // Placeholder guild for orphans
            const campaigns = getCampaigns(recoveryGuildId);
            let recoveryCamp = campaigns.find(c => c.name === "Campagna di Recupero");

            if (!recoveryCamp) {
                console.log(`[Recovery] Creazione "Campagna di Recupero" per sessioni orfane...`);
                // createCampaign returns number ID
                const newId = createCampaign(recoveryGuildId, "Campagna di Recupero");
                recoveryCamp = { id: newId } as any;
            }

            sessionId = `recovered-${uuidv4().substring(0, 8)}`;
            console.log(`🆕 Nessuna sessione trovata per ${file}. Creo sessione di emergenza: ${sessionId} (Campaign: ${recoveryCamp?.id})`);

            // Use the valid campaign ID
            createSession(sessionId, recoveryGuildId, recoveryCamp!.id);
        }

        /*
         * With the session's own context, not three nulls.
         *
         * An orphan found by this scan belongs to an evening that has a campaign, a place
         * and a year; registering it without them left rows whose location, character and
         * year stayed empty for good — the shape that made session 20's lost fragments
         * unreadable even after they were found.
         */
        const recoveredCampaignId = getSessionCampaignId(sessionId);
        const recoveredPlace = recoveredCampaignId ? getCampaignLocationById(recoveredCampaignId) : null;
        const recoveredYear = recoveredCampaignId ? getCampaignById(recoveredCampaignId)?.current_year ?? null : null;
        addRecording(
            sessionId,
            file,
            filePath,
            userId,
            timestamp,
            recoveredPlace?.macro || null,
            recoveredPlace?.micro || null,
            recoveredYear,
        );
        affectedSessionIds.add(sessionId);

        recoveredCount++;
    }

    if (recoveredCount > 0) {
        console.log(`✅ Recupero completato: ${recoveredCount} file orfani ripristinati.`);
    }

    // Return only the set of session IDs that were affected by recovery
    return [...affectedSessionIds];
}

async function enqueueOrphanedSessions(sessionIds: string[]) {
    for (const sessionId of sessionIds) {
        const session = db.prepare('SELECT guild_id FROM sessions WHERE session_id = ?')
            .get(sessionId) as { guild_id: string } | undefined;
        if (!session?.guild_id) {
            console.warn(`[Recovery] Sessione orfana ${sessionId} senza guild: skip.`);
            continue;
        }
        resetUnfinishedRecordings(sessionId);
        const channelId = getGuildConfig(session.guild_id, 'summary_channel_id')
            || getGuildConfig(session.guild_id, 'cmd_channel_id')
            || undefined;
        await enqueueSessionProcessing(sessionId, session.guild_id, channelId);
        console.log(`[Recovery] Sessione orfana ${sessionId} accodata.`);
    }
}

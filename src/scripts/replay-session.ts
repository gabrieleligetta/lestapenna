/**
 * Runs a session that already happened through the pipeline as it stands today.
 *
 * The recordings are the packets Discord actually sent, kept until the session is
 * processed. That makes every past session a test case — but only if something
 * can play them back, otherwise «we save the packets so we can test against them»
 * is a sentence rather than a capability.
 *
 * This is that something, and it is deliberately the smallest version of it: it
 * calls the REAL gates and the REAL filter chain, on the REAL files, and prints
 * what today's pipeline would decide about each one. It does not write to the
 * database, does not upload anything, and does not call a paid model. Two runs of
 * it across a change are a diff.
 *
 * The separation is the one Janus draws between a `.mjr` dump and `janus-pp-rec`:
 * the recorder writes what arrived, and a second program decides what it means.
 *
 * What it cannot replay yet: the silence injector. Its decisions depend on the
 * arrival time of every packet, and those are not stored — see the timing
 * metadata still open in the plan. Everything downstream of the file on disk is
 * here.
 *
 * Usage:
 *   DISABLE_REDIS=true npx ts-node src/scripts/replay-session.ts <sessionId>
 *   DISABLE_REDIS=true npx ts-node src/scripts/replay-session.ts <sessionId> --keep
 */

// Before any import that reaches the queues: a replay is an offline reading, and
// it must not open a Redis connection that then keeps the process alive.
process.env.DISABLE_REDIS = process.env.DISABLE_REDIS ?? 'true';

import * as fs from 'fs';
import * as path from 'path';

interface FileVerdict {
    filename: string;
    bytes: number;
    durationSec: number | null;
    speechSec: number | null;
    peakDb: number | null;
    voicedSec: number | null;
    /** Silero VAD's top voice probability: under 0.5 the words would be doubted as `no_voice_heard`. */
    vadMax?: number | null;
    verdict: string;
}

async function main(): Promise<void> {
    const sessionId = process.argv[2];
    const keepCleaned = process.argv.includes('--keep');
    if (!sessionId) {
        console.error('Uso: replay-session.ts <sessionId> [--keep]');
        process.exit(1);
    }

    const { config } = await import('../config');
    const { getSessionRecordings } = await import('../db');
    const { downloadFromOracle } = await import('../services/backup');
    const {
        cleanForTranscription,
        transcriptionAudioPath,
        hasNoVoice,
        isBelowSpeechFloor,
        probeAudioLevels,
        probeVoicing,
        probeVoiceNet,
    } = await import('../services/audioConvert');
    const { MIN_USEFUL_SEGMENT_BYTES } = await import('../services/segmentSink');

    const recordings = getSessionRecordings(sessionId);
    if (recordings.length === 0) {
        console.error(`Nessuna registrazione per la sessione ${sessionId}.`);
        process.exit(1);
    }

    console.log(`\nSessione ${sessionId}: ${recordings.length} segmenti\n`);
    const verdicts: FileVerdict[] = [];

    for (const recording of recordings) {
        const filePath = recording.filepath || path.join(config.paths.recordingsDir, recording.filename);

        // The bucket is where a session lives once the local copy is gone, which is
        // most of the time: the local file is removed as soon as its transcription
        // lands. A replay that only worked on fresh sessions would be useless.
        if (!fs.existsSync(filePath)) {
            const restored = await downloadFromOracle(recording.filename, filePath, sessionId);
            if (!restored) {
                verdicts.push({
                    filename: recording.filename, bytes: 0,
                    durationSec: null, speechSec: null, peakDb: null, voicedSec: null,
                    verdict: 'ASSENTE (né locale né sul bucket)',
                });
                continue;
            }
        }

        const bytes = fs.statSync(filePath).size;
        if (bytes < MIN_USEFUL_SEGMENT_BYTES) {
            verdicts.push({
                filename: recording.filename, bytes,
                durationSec: null, speechSec: null, peakDb: null, voicedSec: null,
                verdict: `SKIPPED (sotto ${MIN_USEFUL_SEGMENT_BYTES} byte)`,
            });
            continue;
        }

        // The filter chain the worker applies, on the real file. This is where a
        // format the cleaner cannot read shows up as an error instead of as a
        // mysteriously empty transcript three weeks later.
        const cleaned = transcriptionAudioPath(filePath, 'replay');
        let audioPath = filePath;
        try {
            await cleanForTranscription(filePath, cleaned, { sessionId, file: recording.filename });
            audioPath = cleaned;
        } catch (error) {
            console.warn(`  ⚠️ ${recording.filename}: catena di filtri fallita — ${(error as Error).message}`);
        }

        const levels = await probeAudioLevels(audioPath);
        const voice = await probeVoicing(audioPath);
        const vadMax = await probeVoiceNet(filePath.toLowerCase().endsWith('.pcm') ? audioPath : filePath);

        let verdict = 'TRASCRITTO';
        if (isBelowSpeechFloor(levels)) verdict = `SKIPPED (picco ${levels!.maxDb} dB)`;
        else if (hasNoVoice(voice, vadMax)) verdict = 'SKIPPED (nessuna voce umana)';

        verdicts.push({
            filename: recording.filename,
            bytes,
            durationSec: levels?.durationSec ?? null,
            speechSec: levels?.speechSec ?? null,
            peakDb: levels?.maxDb ?? null,
            voicedSec: voice?.voicedSec ?? null,
            vadMax,
            verdict,
        });

        if (!keepCleaned && audioPath === cleaned) {
            try { fs.unlinkSync(cleaned); } catch { /* già sparito */ }
        }
    }

    const pad = (value: string | number | null | undefined, width: number) =>
        String(value ?? '—').padStart(width);

    console.log('file                              byte   durata  parlato   picco   voce   rete  esito');
    for (const v of verdicts) {
        console.log(
            v.filename.slice(0, 32).padEnd(32),
            pad(v.bytes, 8),
            pad(v.durationSec?.toFixed(1), 7),
            pad(v.speechSec?.toFixed(1), 8),
            pad(v.peakDb, 6),
            pad(v.voicedSec?.toFixed(1), 5),
            pad(v.vadMax?.toFixed(2), 5),
            ' ' + v.verdict,
        );
    }

    const skipped = verdicts.filter(v => v.verdict.startsWith('SKIPPED')).length;
    const missing = verdicts.filter(v => v.verdict.startsWith('ASSENTE')).length;
    console.log(
        `\n${verdicts.length} segmenti · ${verdicts.length - skipped - missing} trascritti · `
        + `${skipped} scartati · ${missing} assenti\n`,
    );

    // The one number worth reading first: a session whose segments have all gone
    // is a session that can no longer be replayed, whatever the rest of it says.
    if (missing > 0) {
        console.warn(`⚠️ ${missing} segmenti non sono più recuperabili: quella parte della sessione non è più riproducibile.`);
    }
}

main().then(
    () => process.exit(0),
    (error) => {
        console.error('Replay fallito:', error);
        process.exit(1);
    },
);

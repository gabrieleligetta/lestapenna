/**
 * Checks `probeVoiceNet` against a reference run of Silero VAD (30-11-2026).
 *
 *   npx ts-node src/scripts/voice-net-parity.ts <audio_net.csv> <audio dir> [limit]
 *
 * The csv is ml-study's `data/audio_net.csv` (filename,vad_max,… from the Python package), the
 * directory holds the same .ogg files. The thresholds of `no_voice_heard` and of the second
 * opinion were measured on those numbers, so the two runs must take the same decisions:
 * under `voiceNetSilentMax()` or not, at least `VOICE_NET_SURE` or not. Run it after touching
 * the model file or the probe.
 */
import fs from 'fs';
import path from 'path';
import { probeVoiceNet, VOICE_NET_SURE, voiceNetSilentMax } from '../services/audioConvert';

async function main(): Promise<void> {
    const [csv, dir, limit] = process.argv.slice(2);
    if (!csv || !dir) throw new Error('usage: voice-net-parity.ts <audio_net.csv> <audio dir> [limit]');
    const rows = fs.readFileSync(csv, 'utf8').trim().split('\n').slice(1, 1 + Number(limit || Infinity)).map(l => l.split(','));
    const silent = voiceNetSilentMax();
    let differ = 0;
    let gap = 0;
    const started = Date.now();
    for (const [file, reference] of rows) {
        const expected = Number(reference);
        const got = await probeVoiceNet(path.join(dir, file));
        if (got === null) { differ++; console.log(`no measurement: ${file}`); continue; }
        // Past the sure threshold the probe stops early, so only the band below it compares as numbers.
        if (got < VOICE_NET_SURE) gap = Math.max(gap, Math.abs(expected - got));
        if ((expected < silent) !== (got < silent) || (expected >= VOICE_NET_SURE) !== (got >= VOICE_NET_SURE)) {
            differ++;
            console.log(`different decision: ${file} reference ${expected} probe ${got.toFixed(4)}`);
        }
    }
    console.log(`${rows.length} files, ${differ} different decisions, largest gap under ${VOICE_NET_SURE}: ${gap.toFixed(4)}, `
        + `${((Date.now() - started) / rows.length).toFixed(0)} ms per file`);
    process.exit(differ ? 1 : 0);
}

main().catch(error => { console.error(error); process.exit(2); });

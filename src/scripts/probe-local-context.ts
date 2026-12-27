/**
 * Full sweep of how much context each model on an Ollama node can really be given, recorded so
 * sessions can use it.
 *
 * The measuring itself lives in `bard/ai/localContext.ts`, because a session does the same thing
 * on a smaller scale (load once at the known value, step down if it spilled). This script is the
 * expensive half: it climbs the whole ladder on an idle GPU and writes the ceiling it finds, which
 * is why its results are filed as `ladder` and a session's own reading can never lower them.
 *
 * Why measuring beats computing, from the numbers this script produced on a 16GB RTX 5060 Ti:
 *   - Qwen3.5-9B Q8_0 — the KV formula in docs/LOCAL-AI-AUTOCONFIG.md says 132 KiB/token at fp16,
 *     so 33GB at its declared 262144 and nothing past ~38k. It holds 131072, at ~32.5 KiB/token:
 *     the formula is 4x off, because Ollama quantizes the KV cache and enables flash attention.
 *   - Gemma-4-12B — the formula cannot be evaluated at all (no `head_count_kv` in the metadata),
 *     and its sliding-window attention holds the full 262144 for ~250 MB of extra VRAM.
 *
 * Usage:
 *   npm run ai:probe-context -- [baseUrl] [model]
 *   PROBE_SAVE=false npm run ai:probe-context     # measure without touching the DB
 *   PROBE_RUNGS=65536,73728,81920,90112,98304 npm run ai:probe-context -- [baseUrl] [model]
 *     # Fine sweep inside one gap of the default ladder instead of the full climb —
 *     # CONTEXT_RUNGS doubles every step, so 65536→131072 is a 64k blind spot.
 *   PROBE_STOP_ON_SPILL=true npm run ai:probe-context -- [baseUrl] [model]
 *     # Stop at the first rung that spills to system RAM instead of climbing to the
 *     # model's ceiling — for "how far can I push this and stay fast", not capacity.
 */

import { measureUsableContext, nodeKeyFor, ollamaVersion } from '../bard/ai/localContext';
import { architecturalContextFor } from '../bard/ai/resolver';
import { initDatabase, localModelContextRepository } from '../db';

const BASE = (process.argv[2] || process.env.OLLAMA_PROBE_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
const ONLY_MODEL = process.argv[3];
const SAVE = process.env.PROBE_SAVE !== 'false';
const CUSTOM_RUNGS = process.env.PROBE_RUNGS
    ?.split(',')
    .map(s => Number.parseInt(s.trim(), 10))
    .filter(n => Number.isFinite(n) && n > 0)
    .sort((a, b) => a - b);
const STOP_ON_SPILL = /^(1|true|yes|on)$/i.test(process.env.PROBE_STOP_ON_SPILL || '');

/** Ollama proxies `:cloud` tags to ollama.com — nothing local to measure. */
const isCloud = (name: string) => name.endsWith(':cloud');

const MB = 1024 * 1024;

async function tags(): Promise<any[]> {
    const response = await fetch(`${nodeKeyFor(BASE)}/api/tags`, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`/api/tags HTTP ${response.status}`);
    const data = await response.json() as { models?: any[] };
    return data.models ?? [];
}

(async () => {
    if (SAVE) initDatabase();

    console.log(`Ollama node: ${BASE}${SAVE ? '' : '  (PROBE_SAVE=false: nothing will be written)'}`);
    if (CUSTOM_RUNGS?.length) {
        console.log(`Custom rungs: ${CUSTOM_RUNGS.join(', ')} (default ladder ignored for this sweep)`);
    }
    if (STOP_ON_SPILL) {
        console.log(`Stopping at first spill: 'usable' below will report the safe, fully-on-GPU context.`);
    }
    const all = await tags();
    const local = all.filter(entry => !isCloud(entry.name));
    console.log(`${local.length} local model(s), ${all.length - local.length} cloud-proxied (not measurable here)\n`);

    const version = await ollamaVersion(BASE);

    for (const entry of local) {
        if (ONLY_MODEL && entry.name !== ONLY_MODEL) continue;

        const architectural = await architecturalContextFor(entry.name, BASE);
        // An embedding model rejects /api/generate outright; probing it through the wrong endpoint
        // reports a working model as one that never loads.
        const embedOnly = (entry.details?.family || '').includes('bert')
            || (entry.capabilities || []).includes('embedding');

        console.log(entry.name);
        console.log(`  weights ............ ${Math.round((entry.size || 0) / MB)} MB on disk`);
        console.log(`  declared context ... ${Number.isFinite(architectural) ? architectural : 'unknown'}`);
        console.log(`  probing:`);

        const sweep = await measureUsableContext(BASE, entry.name, {
            architectural: Number.isFinite(architectural) ? architectural : undefined,
            embedOnly,
            rungs: CUSTOM_RUNGS,
            stopOnSpill: STOP_ON_SPILL,
            onRung: (numCtx, outcome) => {
                const clamped = outcome.grantedContext !== undefined && outcome.grantedContext < numCtx;
                const verdict = outcome.error ? `error: ${outcome.error.substring(0, 70)}`
                    : clamped ? `CLAMPED to ${outcome.grantedContext} (${outcome.vramMB} MB on GPU)`
                        : outcome.fits ? `fits (${outcome.vramMB} MB on GPU)`
                            : `SPILLED (${outcome.vramMB}/${outcome.sizeMB} MB on GPU)`;
                // Throughput is the check on the other two: a context that is resident but runs
                // partly on CPU shows up here long before any counter admits it.
                const speed = outcome.tokensPerSecond ? ` · ${outcome.tokensPerSecond.toFixed(1)} tok/s` : '';
                console.log(`    num_ctx ${String(numCtx).padStart(7)} → ${verdict}${speed}`);
            }
        });

        // Leave the GPU as we found it: the next model's measurement is only honest on a free card.
        await fetch(`${nodeKeyFor(BASE)}/api/generate`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: entry.name, prompt: '', keep_alive: 0 })
        }).catch(() => undefined);

        // Only a spill (or reaching the model's own ceiling) describes the hardware. A sweep that
        // ended on a crash says the GPU was busy or the runner fell over, and writing that as the
        // node's capacity would pin the whole table to whatever rung the failure happened at —
        // which is how a 16GB card once got recorded as holding 4096.
        //
        // `stopOnSpill` also disqualifies a save: `ladder` means "the true measured ceiling", and
        // this mode's `usable` is deliberately a different, more conservative number (the safe,
        // fully-on-GPU boundary) — recording it would quietly narrow every session on this node to
        // "fast" when the pipeline's own policy is that a slower, spilled session that finishes
        // correctly beats one that got chunked for want of trying the next rung.
        const trustworthy = sweep.stoppedBy !== 'error' && sweep.usable > 0 && !STOP_ON_SPILL;
        if (STOP_ON_SPILL && SAVE) {
            console.log(`  (not saved: --stop-on-spill measures the safe boundary, not the node's real ceiling)`);
        }
        if (trustworthy && SAVE) {
            localModelContextRepository.save({
                node_key: nodeKeyFor(BASE),
                model: entry.name,
                usable_context: sweep.usable,
                architectural_context: Number.isFinite(architectural) ? architectural : null,
                ollama_version: version,
                source: 'ladder'
            });
        }

        // The two events, reported apart: one costs speed, the other ends the window.
        const speedEvent = sweep.speedCliffFrom ?? sweep.spilledFrom;
        console.log(`  → speed loss ....... ${speedEvent ? `from ${speedEvent}` : 'never — full speed at every rung that ran'}`
            + (sweep.baselineTokensPerSecond ? ` (baseline ${sweep.baselineTokensPerSecond.toFixed(1)} tok/s)` : ''));

        if (sweep.stoppedBy === 'error') {
            console.log(`  → memory ran out ... at the rung above ${sweep.usable || 'the first'} — but with a CRASH, not a clean refusal`);
            console.log(`    ${sweep.error?.substring(0, 140)}`);
            console.log(`  → NOT RECORDED ..... re-run on an idle GPU; a crash is not a capacity measurement.\n`);
        } else {
            console.log(`  → saturation ....... ${sweep.usable || 'none — the model does not load at all'}`
                + (sweep.gpuOnly && sweep.gpuOnly < sweep.usable ? ` (fully on GPU only up to ${sweep.gpuOnly})` : '')
                + `${trustworthy && SAVE ? ' · saved' : ''}\n`);
        }
    }
})().catch(e => {
    console.error('PROBE FAILED:', e?.message || e);
    process.exit(1);
});

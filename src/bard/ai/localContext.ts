/**
 * The context window a local model can really be given, measured by loading it.
 *
 * Neither number this code used to have was capacity. `DEFAULT_AGENT_NUM_CTX` was a constant
 * nobody measured, and `<arch>.context_length` from the GGUF describes the architecture, not the
 * card the model has to fit on. Measured on a 16GB RTX 5060 Ti: Qwen3.5-9B holds 131072 and
 * Gemma-4-12B the full 262144 — four to eight times what was being asked for.
 *
 * Arithmetic was the obvious alternative and it does not work. The KV-cache formula in
 * docs/LOCAL-AI-AUTOCONFIG.md predicts 132 KiB/token for Qwen3.5-9B, so nothing past ~38k on
 * 16GB; the real figure is ~32.5 KiB/token because Ollama quantizes the KV cache and enables
 * flash attention by default. For Gemma the formula cannot even be evaluated — its metadata omits
 * `head_count_kv` — and its sliding-window attention would break the linear assumption anyway.
 *
 * So: load it and look. Ollama's `/api/ps` reports `size` against `size_vram`; when the second
 * falls short of the first, layers spilled to CPU and that context did not fit. This needs no
 * host access, which is why the `/llm/capabilities` endpoint the design document treats as a
 * prerequisite never had to be built.
 *
 * Two entry points, deliberately different in cost:
 *  - `measureUsableContext` sweeps the ladder. Minutes. Run it out of session.
 *  - `ensureMeasuredContext` loads once at the best known value and only steps down if it
 *    spilled. That load is the one the session was about to do anyway, so in the steady state it
 *    costs nothing.
 */

import { localModelContextRepository, LocalContextSource } from '../../db';
import { fetchWithoutDeadline } from './localTransport';
import { nodeKeyFor } from './resolver';

/** The rungs to try, low enough that a small-context model still gets probed. */
export const CONTEXT_RUNGS = [512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072, 262144, 524288];

/** Ollama's own two figures are not bit-identical even on a clean fit. */
const FIT_SLACK_MB = 16;
const MB = 1024 * 1024;

export interface LoadOutcome {
    fits: boolean;
    sizeMB: number;
    vramMB: number;
    /** What Ollama actually gave, which is not always what was asked for. */
    grantedContext?: number;
    /** Generation throughput at this rung. The functional signal: it collapses when layers run on CPU. */
    tokensPerSecond?: number;
    error?: string;
}

export { nodeKeyFor };

/**
 * Whether measuring the window is worth a model load right now.
 *
 * One predicate, because the measurement and the unload that clears the way for it are decided in
 * two different files, and a phase that unloads without probing pays the reload and protects
 * nothing — the failure the comment beside that unload already describes.
 *
 * An explicit `AGENTIC_OLLAMA_NUM_CTX` settles the question on its own: it beats the measurement
 * in `resolveAgentNumCtx`, so a probe would load the model at the *stored* size, spill whatever
 * does not fit, and then have Ollama reload it at the requested one — changing num_ctx is a
 * reload. Two loads and a measurement nobody reads. Seen on 2026-09-06: probed at 262144, partly
 * in system RAM at 61.8 tok/s, for a run that then asked for 32768.
 */
export function localContextProbeEnabled(): boolean {
    if (Number.parseInt(process.env.AGENTIC_OLLAMA_NUM_CTX || '', 10) > 0) return false;
    return process.env.AGENTIC_LOCAL_CONTEXT_PROBE !== 'false';
}


/**
 * `timeoutMs` is a real bound here, unlike under `fetch`: undici would have cut every one of these
 * at its own 300s regardless, so a load that legitimately takes longer — a large model, a cold
 * cache, a slow disk — used to come back as "probe failed" and cost the node its whole measured
 * window, silently falling back to the 32768 default. The transport below has no deadline of its
 * own, so the number written here is the one that applies.
 */
async function ollamaCall(nodeKey: string, path: string, body?: unknown, timeoutMs = 900_000): Promise<any> {
    const response = await fetchWithoutDeadline(`${nodeKey}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: body ? { 'content-type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await response.text();
    let parsed: any;
    try { parsed = JSON.parse(text); } catch { parsed = { error: text }; }
    if (!response.ok || parsed?.error) throw new Error(parsed?.error || `HTTP ${response.status}`);
    return parsed;
}

export async function ollamaVersion(baseUrl: string): Promise<string | null> {
    try {
        const data = await ollamaCall(nodeKeyFor(baseUrl), '/api/version', undefined, 5000);
        return typeof data?.version === 'string' ? data.version : null;
    } catch {
        return null;
    }
}

/**
 * Loads the model at `numCtx` and reports whether all of it landed on the GPU.
 *
 * `embedOnly` matters: an embedding model answers `/api/embed` and rejects `/api/generate`
 * outright, so probing it through the wrong endpoint reports a working model as one that never
 * loads.
 */
export async function loadAt(baseUrl: string, model: string, numCtx: number, embedOnly = false): Promise<LoadOutcome> {
    const nodeKey = nodeKeyFor(baseUrl);
    let tokensPerSecond: number | undefined;
    try {
        // Enough tokens for the timing to mean something: throughput is the signal that says a
        // context is not merely resident but usable, and one token cannot measure it.
        const reply = await ollamaCall(nodeKey, embedOnly ? '/api/embed' : '/api/generate', embedOnly
            ? { model, input: 'ok', options: { num_ctx: numCtx }, keep_alive: '5m' }
            : { model, prompt: 'Count to twenty.', stream: false, options: { num_ctx: numCtx, num_predict: 32 }, keep_alive: '5m' });

        const evalCount = Number(reply?.eval_count) || 0;
        const evalNanos = Number(reply?.eval_duration) || 0;
        if (evalCount > 0 && evalNanos > 0) tokensPerSecond = evalCount / (evalNanos / 1e9);
    } catch (e: any) {
        return { fits: false, sizeMB: 0, vramMB: 0, error: e?.message || String(e) };
    }

    try {
        const ps = await ollamaCall(nodeKey, '/api/ps', undefined, 15_000);
        const loaded = (ps.models || []).find((m: any) => m.name === model || m.model === model);
        if (!loaded) return { fits: false, sizeMB: 0, vramMB: 0, error: 'loaded but absent from /api/ps' };

        const sizeMB = Math.round((loaded.size || 0) / MB);
        const vramMB = Math.round((loaded.size_vram || 0) / MB);
        const grantedContext = Number(loaded.context_length) || undefined;

        // Two independent ways a rung can fail to be real, and only one of them is a spill.
        //
        // `size` counts the whole model, `size_vram` only the part on the GPU, so a shortfall
        // means layers went to system RAM. That is the capacity signal.
        //
        // The other is quieter: Ollama may serve a smaller window than the one asked for, and
        // then nothing spills — the model simply fits because it is holding less context than
        // requested. Reading that as "the rung fits" would let the whole ladder pass on a node
        // that never honoured a single value. `/api/ps` reports what was actually granted, so
        // check it rather than assume the request was obeyed.
        const onGpu = vramMB >= sizeMB - FIT_SLACK_MB;
        const honoured = grantedContext === undefined || grantedContext >= numCtx;
        return { fits: onGpu && honoured, sizeMB, vramMB, grantedContext, tokensPerSecond };
    } catch (e: any) {
        return { fits: false, sizeMB: 0, vramMB: 0, tokensPerSecond, error: e?.message || String(e) };
    }
}

/**
 * Frees the model before the next measurement.
 *
 * Not politeness: without it each rung loads while the previous instance is still resident under
 * its keep_alive, so the card holds two copies and the climb crashes on a machine that has room
 * for one. Measured that way, a 16GB card looked like it died at 8192 — the same rung answered
 * fine when asked on an idle GPU.
 */
export async function unloadModel(baseUrl: string, model: string): Promise<void> {
    const nodeKey = nodeKeyFor(baseUrl);
    try {
        await ollamaCall(nodeKey, '/api/generate', { model, prompt: '', keep_alive: 0 }, 30_000);
    } catch {
        // Best effort: an unload must never fail a measurement or a run.
    }

    // Asking for the unload is not the same as the VRAM coming back. The runner exits on its own
    // schedule, and loading into memory the dying process still holds is how the next attempt
    // dies with a stack-overrun crash instead of an out-of-memory error. Wait for it to actually
    // be gone — the same race the design doc records for Whisper's stopServer().
    for (let attempt = 0; attempt < 20; attempt++) {
        try {
            const ps = await ollamaCall(nodeKey, '/api/ps', undefined, 10_000);
            const stillThere = (ps.models || []).some((m: any) => m.name === model || m.model === model);
            if (!stillThere) return;
        } catch {
            return;
        }
        await new Promise(resolve => setTimeout(resolve, 500));
    }
}

/** A spill is no longer one of these: it costs speed, it does not end the climb. */
export type SweepStop = 'ceiling' | 'error' | 'spill';

/**
 * A climb marks two independent events, and they answer different questions.
 *
 * **Speed loss** is where generation slows down: layers moved to system RAM and the CPU started
 * doing their work. Structurally it shows as `size_vram` falling short of `size`; functionally as
 * throughput dropping. Both are recorded, because they can disagree — a MoE keeps most of its
 * speed when it spills, since only its active experts are computed, while a dense model does not.
 *
 * **Saturation** is where the window stops being available at all: the model's own ceiling, a
 * request Ollama serves smaller than asked, or a crash.
 *
 * For this pipeline only saturation is a limit. Speed loss is information.
 */
export interface SweepResult {
    /** Saturation: the largest window actually honoured. Spilling to system RAM still counts. */
    usable: number;
    /** The largest window that stayed entirely on the GPU. */
    gpuOnly: number;
    /** First rung whose layers left the GPU. */
    spilledFrom?: number;
    /** First rung where throughput fell materially below the baseline. */
    speedCliffFrom?: number;
    /** Best throughput seen so far, the reference the cliff is measured against. */
    baselineTokensPerSecond?: number;
    /** What ended the climb. A spill no longer does. */
    stoppedBy: SweepStop;
    error?: string;
}

/** Below this share of the baseline, throughput has materially collapsed rather than drifted. */
const SPEED_CLIFF_RATIO = 0.7;

/**
 * Full sweep: the largest rung that still fits entirely on the GPU. Minutes — not for a session.
 *
 * **A spill does not end the climb.** For this pipeline a session that finishes correctly beats a
 * session that finishes quickly: the run has no client timeout and BullMQ holds the lock for two
 * hours, while the dominant quality loss is fragmentation — a smaller window means more chunks,
 * and continuity between chunks is where entities get duplicated and lost. Refusing a rung
 * because Ollama put some layers in system RAM would trade the thing that matters for the thing
 * that does not. So the climb continues past a spill and stops only at the model's own ceiling or
 * at an error.
 *
 * Two numbers come back, because they answer two different questions: `usable` is the largest
 * window that works at all, `gpuOnly` the largest that also stays fast.
 *
 * An error still ends it, and is still not capacity: llama-server crashed, or the node was busy
 * with something else on the same GPU. Errors are retried once, and if they persist the caller is
 * told so rather than handed a number that looks measured.
 */
export async function measureUsableContext(
    baseUrl: string,
    model: string,
    options: {
        architectural?: number;
        embedOnly?: boolean;
        onRung?: (numCtx: number, outcome: LoadOutcome) => void;
        /**
         * Overrides `CONTEXT_RUNGS` for this sweep only. `CONTEXT_RUNGS` doubles
         * at every step, which is fine for finding the ceiling but leaves a
         * blind gap between two rungs (65536→131072 is 64k wide) — pass a
         * finer list to find exactly where a spill starts inside one gap.
         */
        rungs?: number[];
        /**
         * Stop at the first spill instead of climbing to the model's ceiling
         * (the module doc's default philosophy — "a spill does not end the
         * climb" — is a decision for a *session*, which has no client
         * timeout and would rather finish slow than get chunked; it is not
         * the right default for a quick "how far can I push this and stay
         * fast" probe). With this set, `usable` reports the safe, still
         * fully-on-GPU context — equal to `gpuOnly` — not the ladder's usual
         * "works at all, however slow" answer.
         */
        stopOnSpill?: boolean;
    } = {}
): Promise<SweepResult> {
    const ceiling = options.architectural && options.architectural > 0 ? options.architectural : Infinity;
    const rungs = (options.rungs ?? CONTEXT_RUNGS).filter(r => r <= ceiling);
    const result: SweepResult = { usable: 0, gpuOnly: 0, stoppedBy: 'ceiling' };

    for (const rung of rungs) {
        // Each rung is measured on a card holding nothing else of ours.
        await unloadModel(baseUrl, model);
        let outcome = await loadAt(baseUrl, model, rung, options.embedOnly);
        if (outcome.error) {
            await unloadModel(baseUrl, model);
            await new Promise(resolve => setTimeout(resolve, 5000));
            outcome = await loadAt(baseUrl, model, rung, options.embedOnly);
        }
        options.onRung?.(rung, outcome);

        // --- saturation: the memory really ran out, or the window was not served ---
        if (outcome.error) return { ...result, stoppedBy: 'error', error: outcome.error };
        if (outcome.grantedContext !== undefined && outcome.grantedContext < rung) return result;

        // --- speed loss: still works, just not on the fast path any more ---
        if (!outcome.fits && result.spilledFrom === undefined) result.spilledFrom = rung;
        // `usable`/`gpuOnly` are deliberately NOT updated for this rung: the caller asked for
        // the safe boundary, and this rung is the first one past it.
        if (!outcome.fits && options.stopOnSpill) return { ...result, stoppedBy: 'spill' };
        if (outcome.tokensPerSecond) {
            // The reference is the best rung seen, not the first. The first is a cold load and can
            // be the slowest of the run — on a MoE that spills from rung one it read 32 tok/s
            // while the next rungs did 65, and anchoring on it reported a speed cliff at 512 on a
            // model that was about to double its throughput.
            if (result.speedCliffFrom === undefined
                && result.baselineTokensPerSecond !== undefined
                && outcome.tokensPerSecond < result.baselineTokensPerSecond * SPEED_CLIFF_RATIO) {
                result.speedCliffFrom = rung;
            }
            result.baselineTokensPerSecond = Math.max(result.baselineTokensPerSecond ?? 0, outcome.tokensPerSecond);
        }

        result.usable = rung;
        if (outcome.fits) result.gpuOnly = rung;
    }

    return result;
}

/**
 * What a session should use, and the load it needed anyway.
 *
 * Starts from the stored measurement (or `fallback`), loads once, and steps down only when that
 * load **fails** — not when it merely spills into system RAM. Spilling costs speed, and this
 * pipeline does not trade context for speed: the run has no client timeout, BullMQ holds the lock
 * for two hours, and a narrower window means more chunks, which is where continuity between
 * chunks breaks and entities get duplicated or lost. A slow session that finishes is the goal; a
 * fast one that had to be cut into twice as many pieces is not.
 *
 * `AGENTIC_LOCAL_CONTEXT_GPU_ONLY=true` restores the speed-first behaviour for a table that would
 * rather keep everything on the card.
 *
 * The reading is filed as `session-verify`, which the repository refuses to let overwrite a
 * higher full sweep — a step-down here may just mean Whisper was holding the GPU at that moment.
 */
export async function ensureMeasuredContext(
    baseUrl: string,
    model: string,
    fallback: number,
    options: { architectural?: number } = {}
): Promise<number> {
    const nodeKey = nodeKeyFor(baseUrl);
    const stored = localModelContextRepository.get(nodeKey, model);
    const ceiling = options.architectural && options.architectural > 0 ? options.architectural : Infinity;

    // A node nobody ever swept has no ceiling on record, and this function only ever *descends*:
    // starting from `fallback` it would confirm 32768 and stop, on a card that may well hold eight
    // times that. It did exactly that on a 16GB RTX 5060 Ti holding a 27B at 262144 — the session
    // ran in three chunks for want of a measurement that takes minutes, once, per model and node.
    //
    // So the first time a pair is seen, climb properly: `measureUsableContext` goes bottom-up,
    // which is the safe direction (a rung that cannot be allocated errors on a small load, not on
    // the largest one), files the result as `ladder`, and every later session just loads at the
    // number it found. Minutes once, against a permanently narrower window for that table — and a
    // narrower window is the dominant quality loss here, because it is what forces chunking.
    //
    // The version call doubles as the liveness check, and has to happen first: a node that is
    // down would otherwise be swept rung by rung, each failure paying the unload's wait for VRAM
    // that is never coming back, before arriving at the same fallback one failed load gives.
    const version = !stored && process.env.AGENTIC_LOCAL_CONTEXT_SWEEP !== 'false'
        ? await ollamaVersion(baseUrl)
        : null;
    if (version) {
        console.log(`[LocalContext] ${model}@${nodeKey}: mai misurato, salita completa (minuti, una volta sola).`);
        const sweep = await measureUsableContext(baseUrl, model, { architectural: options.architectural });
        if (sweep.usable > 0) {
            localModelContextRepository.save({
                node_key: nodeKey,
                model,
                usable_context: sweep.usable,
                architectural_context: Number.isFinite(ceiling) ? ceiling : null,
                ollama_version: version,
                source: 'ladder' as LocalContextSource
            });
            console.log(`[LocalContext] ${model}: salita completata, ${sweep.usable} usabile (interamente su GPU fino a ${sweep.gpuOnly}).`);
            return sweep.usable;
        }
        console.warn(`[LocalContext] ${model}@${nodeKey}: salita senza risultato (${sweep.error || sweep.stoppedBy}); proseguo con ${fallback}.`);
    }

    const target = Math.min(stored?.usable_context || fallback, ceiling);

    const descending = CONTEXT_RUNGS.filter(rung => rung <= target).reverse();
    if (descending.length === 0) return target;

    for (const rung of descending) {
        const outcome = await loadAt(baseUrl, model, rung);
        if (outcome.error) {
            // An unreachable or broken node must not take the session down with it: fall back to
            // the behaviour that shipped before any of this existed.
            console.warn(`[LocalContext] ${model}@${nodeKey}: probe failed (${outcome.error.substring(0, 120)}); using ${fallback}.`);
            return Math.min(fallback, ceiling);
        }
        const clamped = outcome.grantedContext !== undefined && outcome.grantedContext < rung;
        if (clamped) {
            console.warn(`[LocalContext] ${model}: asked ${rung}, served ${outcome.grantedContext}; stepping down.`);
            continue;
        }
        if (!outcome.fits) {
            const speed = outcome.tokensPerSecond ? `, ${outcome.tokensPerSecond.toFixed(1)} tok/s` : '';
            if (process.env.AGENTIC_LOCAL_CONTEXT_GPU_ONLY === 'true') {
                console.warn(`[LocalContext] ${model}: num_ctx ${rung} spilled (${outcome.vramMB}/${outcome.sizeMB} MB on GPU${speed}), stepping down.`);
                continue;
            }
            // Kept on purpose: slower, but the window stays wide and the session stays whole.
            console.log(`[LocalContext] ${model}: num_ctx ${rung} runs partly in system RAM (${outcome.vramMB}/${outcome.sizeMB} MB on GPU${speed}) — kept.`);
        }

        if (rung !== stored?.usable_context) {
            localModelContextRepository.save({
                node_key: nodeKey,
                model,
                usable_context: rung,
                architectural_context: Number.isFinite(ceiling) ? ceiling : null,
                ollama_version: await ollamaVersion(baseUrl),
                source: 'session-verify' as LocalContextSource
            });
        }
        console.log(`[LocalContext] ${model}: num_ctx ${rung} (${outcome.vramMB} MB on GPU).`);
        return rung;
    }

    console.warn(`[LocalContext] ${model}: nothing fits down to ${CONTEXT_RUNGS[0]}; using ${fallback}.`);
    return Math.min(fallback, ceiling);
}

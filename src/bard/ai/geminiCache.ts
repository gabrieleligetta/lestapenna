/**
 * Gemini explicit context caching for the summary pipeline.
 *
 * The semi-agentic flow sends the same invariant block — the session transcript, the cast, the
 * dynamic memory, the manifesto — once per turn, across four phases, for ~302.000 input tokens on
 * a single session. Implicit caching sometimes absorbs that and sometimes does not: on session 1
 * the Scout came back 91% cached in the JSON arm and 0% in the `code` arm, on byte-identical
 * material. An explicit cache turns that discount into something we declare instead of something
 * the provider may or may not grant.
 *
 * ## The constraint that shapes everything here
 *
 * A `generateContent` request carrying `cachedContent` **cannot** also set `system_instruction`,
 * `tools` or `tool_config` — the API answers 400 `CachedContent can not be used with
 * GenerateContent request setting system_instruction, tools or tool_config` (verified against the
 * live API, not quoted). Those three must live inside the cache. Two consequences, both load
 * bearing:
 *
 *  - a cache is bound to one system instruction and one tool set, so phases can share a cache only
 *    if they share both. `bard/agent/summaryAgents.ts` and `bard/agent/questLifecycle.ts` already
 *    build the same tools; the system prompts were unified so the three can share one cache;
 *  - `toolConfig.mode` is fixed at creation, so the per-turn ANY → AUTO → NONE switching in
 *    `agent/geminiNative.ts` cannot ride on a cached request. See that file for how each of the
 *    three modes is preserved anyway.
 *
 * `responseJsonSchema` and `responseMimeType` are NOT on the forbidden list and stay per-request,
 * so structured output survives — which is what makes this usable for the Analyst and the Writer.
 *
 * ## The economics, and why the gate is where it is
 *
 * Creation is billed at the **full input rate**, once (confirmed by Google on the developer
 * forum); each reuse costs 0,1× ($0,075 against $0,75 per million on gemini-3.7-flash); storage
 * costs $0,50 per million tokens per hour, prorated. For a block sent K times:
 *
 *     without: K · B · p            with: B · p + K · 0,1 · B · p + storage
 *     worth it when K > 1,11 — in practice K >= 2
 *
 * So a cache nobody reuses is a small loss, not a small win, and the gate below refuses one that
 * cannot pay for itself: wrong provider, feature off, or a block under the model's 4.096-token
 * minimum.
 *
 * ## It is billed by the hour, so deletion is part of the design
 *
 * Three defences, and all three are needed:
 *  1. `releaseSessionCaches` from the `finally` of `generateSummary` — the normal exit, the throw,
 *     and the quest-lifecycle rethrow;
 *  2. a TTL, so a process that dies between creation and that `finally` heals by itself rather
 *     than billing forever;
 *  3. `sweepOrphanCaches`, the only defence against a SIGKILL, which no `finally` survives.
 */

import * as crypto from 'crypto';
import type { ResolvedCredentials } from './types';
import { getGeminiAi } from '../geminiNativeGenerate';
import { supportsExplicitCache } from './resolver';
import { countTokens } from './tokenEstimate';
import { monitor } from '../../monitor';

/** Everything this process created, so it can be deleted again. Keyed by the caller's `key`. */
interface CacheEntry {
    name: string;
    tokens: number;
    model: string;
    creds: ResolvedCredentials;
    createdAt: number;
    sessionId: string;
}

const registry = new Map<string, CacheEntry>();

/** What marks a cache as ours in `caches.list()`. The only thing a sweep may delete. */
const DISPLAY_PREFIX = 'lestapenna';

/**
 * The floor under which the API will not cache at all on Gemini 3.x. Asking anyway costs a
 * round trip and a 400, so the check happens here.
 */
const MIN_CACHEABLE_TOKENS = parseInt(process.env.GEMINI_CACHE_MIN_TOKENS || '4096', 10);

/**
 * How long a cache is allowed to outlive the process that made it.
 *
 * It is a **backstop**, not the mechanism: the `finally` in `generateSummary` deletes the cache on
 * every ordinary exit, and `sweepOrphanCaches` collects what a SIGKILL left behind on the next
 * run. This number only decides how much a leak costs before it heals by itself — at $0,50 per
 * million tokens per hour, a stranded 37k-token cache is about two cents an hour.
 *
 * It was fifteen minutes, and that was too clever by half. A session that retries a script and
 * waits out a few 503s takes longer than that, so the cache expired *mid-run*: measured on session
 * 1, the Writer lost it and fell back to sending the block inline, and the phase after it had to
 * pay a second full-price creation. Guarding two cents an hour cost more than two cents.
 *
 * An hour — the API's own default — comfortably covers a session while keeping a leak cheap. The
 * pathological case is still handled, because a bench run set to ride out an outage can wait
 * longer than any TTL: see `isMissingCacheError`.
 */
export const CACHE_TTL_SECONDS = parseInt(process.env.GEMINI_CACHE_TTL_SECONDS || '3600', 10);

/**
 * The cache this run was using is gone from the server.
 *
 * It happens for one ordinary reason: no TTL can cover every wait. A bench run set to ride out a
 * provider outage waits close to two hours on a single call, which outlives any cache lifetime
 * worth granting — an hour of leaked cache is cheap, two hours of it less so. Losing the cache
 * that way is a normal thing to survive, not an error to report: the block goes back inline and
 * the run continues at the undiscounted price.
 *
 * Matched on the message rather than the status because the two are not the same across the
 * resource's lifetime: an expired name answers 403 on some paths and 404 on others.
 */
export function isMissingCacheError(error: any): boolean {
    const status = error?.status ?? error?.code;
    const message = `${error?.message || ''} ${error?.cause?.message || ''}`.toLowerCase();
    if (!message.includes('cachedcontent') && !message.includes('cached content')) return false;
    return status === 403 || status === 404 || message.includes('not found') || message.includes('permission');
}

export interface CacheHandle {
    name: string;
    tokens: number;
}

export interface AcquireCacheParams {
    creds: ResolvedCredentials;
    model: string;
    /**
     * Identity of the cached *content* — typically the session plus a digest of the block.
     *
     * It deliberately says nothing about which phase is asking. A cache is the triple
     * (contents, systemInstruction, tools), so that is what the registry key is derived from
     * below: two callers that agree on all three share one cache without having to know about
     * each other, and two that differ on any of them get their own without having to remember to
     * ask. Putting the phase in the key here — which is the obvious thing to do — silently splits
     * the one shared cache back into three, which is most of the saving gone.
     */
    key: string;
    /** The session this belongs to, so `releaseSessionCaches` can find it. */
    sessionId: string;
    /** The invariant block. Becomes the cache's single `user` turn. */
    text: string;
    systemInstruction: string;
    /** Already in the SDK's `ToolListUnion` shape, e.g. `[{ functionDeclarations }]`. */
    tools?: any[];
}

/**
 * How a cache says it is ours, and whose session it belongs to.
 *
 * `key` already begins with the session id (see `agent/sessionCache.ts`), so this does not repeat
 * it. That is not tidiness: the field is capped at 128 characters, and naming the session twice —
 * a UUID is 36 of them — pushed a real name to 100 with the guild id, close enough to the cap that
 * a longer id would have truncated the tail. `sweepOrphanCaches` decides ownership by looking for
 * `:<sessionId>:` inside this string, so a truncated name is an orphan the sweep cannot see, left
 * running on the meter.
 */
function displayNameFor(creds: ResolvedCredentials, key: string): string {
    return `${DISPLAY_PREFIX}:${creds.scope.guildId}:${key}`.slice(0, 128);
}

/**
 * The triple a Gemini cache actually is — plus the model it lives on — as one registry key.
 *
 * A cache is bound to exactly one model: it cannot be read by another. Leaving the model out of
 * the identity was a silent bug, not a simplification: when two phases that *share* a cache key
 * (the Analyst and the Writer, on the same session block) resolve to different models, the second
 * one's `acquireCache` saw the first's registry entry, failed the `model` check, created a new
 * cache and `registry.set` overwrote the old entry — orphaning it. `releaseSessionCaches` could
 * then reach only the last one; the rest leaked until the TTL backstop. With the model in the key,
 * mixed models land on separate entries that each release cleanly, while same-model phases still
 * collapse onto one cache as intended.
 */
function cacheIdentity(params: AcquireCacheParams): string {
    const shape = crypto.createHash('sha256')
        .update(params.model)
        .update('\u0000')
        .update(params.systemInstruction)
        .update('\u0000')
        .update(JSON.stringify(params.tools ?? []))
        .digest('hex')
        .slice(0, 16);
    return `${params.key}:${shape}`;
}

/**
 * The cache for this payload, created on first use and reused afterwards.
 *
 * `null` means "send the text inline, exactly as before". Every refusal path answers `null` rather
 * than throwing: a cache is an optimisation, and an optimisation that can fail a session is worse
 * than no optimisation. The caller's fallback is one string concatenation.
 */
export async function acquireCache(params: AcquireCacheParams): Promise<CacheHandle | null> {
    const registryKey = cacheIdentity(params);
    const existing = registry.get(registryKey);
    if (existing && existing.model === params.model) {
        return { name: existing.name, tokens: existing.tokens };
    }

    if (!supportsExplicitCache(params.model)) return null;

    const tokens = countTokens(params.text);
    if (tokens < MIN_CACHEABLE_TOKENS) {
        console.log(`[GeminiCache] ⏩ blocco troppo piccolo per la cache (${tokens} < ${MIN_CACHEABLE_TOKENS} token): inline.`);
        return null;
    }

    const startedAt = Date.now();
    try {
        const cache = await getGeminiAi(params.creds).caches.create({
            model: params.model,
            config: {
                contents: [{ role: 'user', parts: [{ text: params.text }] }],
                systemInstruction: params.systemInstruction,
                ...(params.tools?.length ? { tools: params.tools } : {}),
                // Fixed for the cache's whole life: the request may not carry a toolConfig.
                ...(params.tools?.length ? { toolConfig: { functionCallingConfig: { mode: 'AUTO' } } } : {}),
                ttl: `${CACHE_TTL_SECONDS}s`,
                displayName: displayNameFor(params.creds, params.key),
            },
        } as any);

        const name = cache?.name;
        if (!name) throw new Error('caches.create returned no resource name');
        const cachedTokens = cache.usageMetadata?.totalTokenCount ?? tokens;

        registry.set(registryKey, {
            name,
            tokens: cachedTokens,
            model: params.model,
            creds: params.creds,
            createdAt: Date.now(),
            sessionId: params.sessionId,
        });
        // Creating a cache is billed at the FULL input rate, once — Google says so explicitly, and
        // it is the whole reason the break-even sits at two reuses. But `caches.create` returns no
        // usage the generation path would ever see: the tokens reappear later only as
        // `cachedContentTokenCount`, at a tenth of the price. Left unlogged, the ledger showed the
        // discount without the charge that buys it, and reported session 1 at $0,078 against a true
        // $0,106 — the cache looking a third cheaper than it is, which is the one direction a cost
        // layer must never be wrong in.
        monitor.logAIRequestWithCost(
            'cache-create', 'gemini', params.model,
            cachedTokens, 0, 0, Date.now() - startedAt, false,
        );
        console.log(`[GeminiCache] 💾 cache creata ${name} · ${cachedTokens.toLocaleString()} token · TTL ${CACHE_TTL_SECONDS}s`);
        return { name, tokens: cachedTokens };
    } catch (error: any) {
        console.warn(`[GeminiCache] ⚠️ creazione fallita, proseguo inline: ${error?.message || String(error)}`);
        return null;
    }
}

/**
 * Deletes one cache and forgets it. Takes the *registry* key from `cacheIdentity`, not a caller's
 * content key, which is why it stays inside this module: `releaseSessionCaches` is the door.
 */
async function releaseCache(key: string): Promise<void> {
    const entry = registry.get(key);
    if (!entry) return;
    registry.delete(key);
    // The one cost no token count contains: storage accrues for as long as the cache lived, and
    // this is the moment we know how long that was. Logged as a `cache-storage` row priced by
    // time, not tokens — see `monitor/engine.ts#logCacheStorageCost`. A cache that died with the
    // process (never released, only swept by TTL) is not logged here; its cost is bounded by the
    // TTL and is a fraction of a cent, which is the honest ceiling on what this misses.
    const heldSeconds = Math.max(0, Math.round((Date.now() - entry.createdAt) / 1000));
    monitor.logCacheStorageCost('gemini', entry.model, entry.tokens, heldSeconds);
    try {
        await getGeminiAi(entry.creds).caches.delete({ name: entry.name } as any);
        console.log(`[GeminiCache] 🧹 cache cancellata ${entry.name}`);
    } catch (error: any) {
        // The TTL is the backstop: say so loudly, because until it expires this is still billed.
        console.warn(`[GeminiCache] ⚠️ cancellazione fallita per ${entry.name} (scade da sola entro ${CACHE_TTL_SECONDS}s): ${error?.message || String(error)}`);
    }
}

/** Every cache this session created. Belongs in a `finally`, never in a happy path. */
export async function releaseSessionCaches(sessionId: string): Promise<void> {
    const keys = [...registry.entries()].filter(([, e]) => e.sessionId === sessionId).map(([k]) => k);
    for (const key of keys) await releaseCache(key);
}

/**
 * Caches this instance left behind, deleted.
 *
 * The only defence against a process that never ran its `finally`. It deletes exclusively what
 * carries our `displayName` prefix, and within that only what is safe to remove:
 *
 *  - anything belonging to the session about to run — a rerun owns its predecessor's leftovers;
 *  - anything older than twice the TTL, which no live run can still be using.
 *
 * A live cache from a *concurrent* session is neither, and survives.
 */
export async function sweepOrphanCaches(creds: ResolvedCredentials, sessionId?: string): Promise<number> {
    const staleBefore = Date.now() - CACHE_TTL_SECONDS * 2000;
    let deleted = 0;
    try {
        const ai = getGeminiAi(creds);
        for await (const cache of await ai.caches.list({ config: { pageSize: 100 } } as any)) {
            const display = (cache as any).displayName || '';
            if (!display.startsWith(`${DISPLAY_PREFIX}:`)) continue;

            const ownedBySession = Boolean(sessionId) && display.includes(`:${sessionId}:`);
            const createdAt = Date.parse((cache as any).createTime || '') || 0;
            if (!ownedBySession && !(createdAt && createdAt < staleBefore)) continue;

            try {
                await ai.caches.delete({ name: (cache as any).name } as any);
                deleted++;
                console.log(`[GeminiCache] 🧹 orfana rimossa ${(cache as any).name} (${display})`);
            } catch (error: any) {
                console.warn(`[GeminiCache] ⚠️ orfana non rimossa ${(cache as any).name}: ${error?.message || String(error)}`);
            }
        }
    } catch (error: any) {
        console.warn(`[GeminiCache] ⚠️ elenco cache fallito, salto la pulizia: ${error?.message || String(error)}`);
    }
    return deleted;
}

/**
 * Drops a cache from the registry without calling the API.
 *
 * For the one case where deleting it would be wrong because it is already gone: the server has
 * expired it, and a `caches.delete` would only add a 404 to the log. The caller falls back to
 * sending the block inline, which is the same thing every non-Gemini path does anyway.
 */
export function forgetCache(name: string): void {
    for (const [key, entry] of registry) {
        if (entry.name === name) registry.delete(key);
    }
}

/** Test seam: what this process still believes it owns. */
export function trackedCacheCount(): number {
    return registry.size;
}

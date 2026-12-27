import { clearHealthCache, listOllamaModels, stripV1Suffix } from './resolver';
import { resolveRemoteMachine } from './transcription';
import { fetchWithoutDeadline } from './localTransport';
import type { AiScope } from './types';
import { ensureTableMachineAwake } from '../../services/wake/machine';
import { currentGpuLease } from './gpuLease';

function sameModel(installed: string, requested: string): boolean {
    const normalize = (value: string) => value.endsWith(':latest')
        ? value.slice(0, -':latest'.length)
        : value;
    return normalize(installed) === normalize(requested);
}

export class LocalEmbeddingInstallError extends Error {
    readonly finalizationRetry: { provider: string; model: string; kind: string };

    constructor(readonly model: string, message: string, readonly cause?: unknown) {
        super(message);
        this.name = 'LocalEmbeddingInstallError';
        this.finalizationRetry = { provider: 'ollama', model, kind: 'MODEL_INSTALL' };
    }
}

/**
 * Ensures an Ollama embedding model exists on the table's machine.
 *
 * The remote URL ends in `/ollama/v1`; removing `/v1` reaches the companion's
 * authenticated transparent Ollama proxy. `/api/pull` is Ollama's idempotent
 * install operation, so setup and a resumed pipeline may safely ask twice.
 */
export async function ensureLocalEmbeddingModel(
    scope: AiScope,
    baseUrl: string,
    model: string,
): Promise<'already-installed' | 'installed'> {
    const authHeaders = resolveRemoteMachine(scope)?.authHeaders ?? {};
    let installed = await listOllamaModels(baseUrl, authHeaders);
    const machine = resolveRemoteMachine(scope);
    if (installed === null && machine) {
        const wake = await ensureTableMachineAwake(machine, scope.guildId);
        if (wake.awake) {
            clearHealthCache();
            installed = await listOllamaModels(baseUrl, authHeaders);
        }
    }
    if (installed === null) {
        throw new LocalEmbeddingInstallError(
            model,
            `La companion app non è raggiungibile: impossibile verificare o installare ${model}.`,
        );
    }
    if (installed.some(entry => sameModel(entry.name, model))) return 'already-installed';

    try {
        const response = await fetchWithoutDeadline(`${stripV1Suffix(baseUrl)}/api/pull`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...authHeaders },
            body: JSON.stringify({ model, stream: false }),
        });
        if (!response.ok) {
            const detail = (await response.text()).slice(0, 500);
            throw new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
        }
        return 'installed';
    } catch (cause) {
        throw new LocalEmbeddingInstallError(
            model,
            `La companion app ha risposto, ma non è riuscita a installare ${model}: ${(cause as Error).message}`,
            cause,
        );
    }
}

/** Frees resident chat models immediately before the one final embedding load. */
export async function unloadLocalModelsForEmbedding(
    scope: AiScope,
    baseUrl: string,
    embeddingModel: string,
): Promise<void> {
    const authHeaders = resolveRemoteMachine(scope)?.authHeaders ?? {};
    try {
        const response = await fetchWithoutDeadline(`${stripV1Suffix(baseUrl)}/api/ps`, {
            headers: authHeaders,
        });
        if (!response.ok) return;
        const payload = await response.json() as { models?: Array<{ name?: string; model?: string }> };
        const running = (payload.models ?? [])
            .map(entry => entry.name ?? entry.model)
            .filter((model): model is string => !!model && !sameModel(model, embeddingModel));
        for (const model of running) {
            await fetchWithoutDeadline(`${stripV1Suffix(baseUrl)}/api/generate`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', ...authHeaders },
                body: JSON.stringify({ model, prompt: '', stream: false, keep_alive: 0 }),
            });
        }
        if (running.length > 0) {
            console.log(`[RAG] 🧹 ${running.length} modello/i locali rilasciati prima del batch embedding`);
        }
    } catch (error) {
        // Ollama evicts on demand anyway. This optimization must not turn a
        // healthy embedding endpoint into a failed finalization.
        console.warn(`[RAG] ⚠️ Rilascio preventivo modelli saltato: ${(error as Error).message}`);
    }
}

export type EmbeddingExecution = 'auto' | 'cpu' | 'gpu';

/** What Ollama is holding right now. `null` means that the node could not say. */
async function residentModels(baseUrl: string, authHeaders: Record<string, string>): Promise<string[] | null> {
    try {
        const response = await fetchWithoutDeadline(`${stripV1Suffix(baseUrl)}/api/ps`, { headers: authHeaders });
        if (!response.ok) return null;
        const payload = await response.json() as { models?: Array<{ name?: string; model?: string }> };
        return (payload.models ?? [])
            .map(entry => entry.name ?? entry.model)
            .filter((model): model is string => !!model);
    } catch {
        return null;
    }
}

interface CompanionGpuState {
    owner: 'asr' | 'ollama' | 'image' | null;
    capabilities: { cpuEmbeddingBypass: true };
}

interface CompanionTarget {
    url: string;
    connectTimeoutMs: number;
    authHeaders: Record<string, string>;
}

/** The configured companion only owns the `/ollama` subtree under its own URL. */
function companionForNode(scope: AiScope, baseUrl: string): CompanionTarget | null {
    const machine = resolveRemoteMachine(scope);
    if (!machine) return null;
    const node = stripV1Suffix(baseUrl).replace(/\/+$/, '');
    const companionNode = `${machine.url.replace(/\/+$/, '')}/ollama`;
    return node === companionNode ? machine : null;
}

/**
 * Reads only in-memory coordination state. This is deliberately not `/health`:
 * that route probes every runtime and is too expensive to call for every RAG
 * query inside an agentic turn.
 */
async function readCompanionGpuState(machine: CompanionTarget): Promise<CompanionGpuState | null> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), Math.min(machine.connectTimeoutMs, 5_000));
    try {
        const response = await fetchWithoutDeadline(`${machine.url}/gpu/state`, {
            headers: machine.authHeaders,
            signal: controller.signal,
        });
        if (!response.ok) return null;
        const payload = await response.json() as Partial<CompanionGpuState>;
        if (payload.capabilities?.cpuEmbeddingBypass !== true) return null;
        if (payload.owner !== null && !['asr', 'ollama', 'image'].includes(String(payload.owner))) return null;
        return payload as CompanionGpuState;
    } catch {
        return null;
    } finally {
        clearTimeout(timeout);
    }
}

async function shouldEmbedOnCpu(
    scope: AiScope,
    baseUrl: string,
    model: string,
    authHeaders: Record<string, string>,
    execution: EmbeddingExecution,
): Promise<{ onCpu: boolean; resident: string[] | null; owner: CompanionGpuState['owner'] | null }> {
    const resident = await residentModels(baseUrl, authHeaders);

    // Every signal below asks *Ollama* what holds the card: `residentModels` lists its loaded
    // models, and the companion reports an owner it knows about. A text model served by
    // `llama-server` (the adaptive-KV fork, reached through `LLAMA_CPP_CHAT_BASE_URL`) is
    // invisible to both, so `auto` reads a free card and takes it — evicting the very model the
    // run keeps resident. This override is how such a run declares the card occupied, and it
    // beats an explicit `gpu` because that caller is also asking on the strength of those signals.
    // ponytail: an env flag, not a lease; a second resident engine would deserve a real owner.
    if (process.env.EMBEDDINGS_FORCE_CPU === 'true') return { onCpu: true, resident, owner: null };

    if (execution === 'cpu') return { onCpu: true, resident, owner: null };
    if (execution === 'gpu') return { onCpu: false, resident, owner: null };

    const otherOllamaModel = resident?.some(entry => !sameModel(entry, model)) === true;
    const companion = companionForNode(scope, baseUrl);
    if (!companion) return { onCpu: otherOllamaModel, resident, owner: null };

    const state = await readCompanionGpuState(companion);
    if (state?.owner === 'asr' || state?.owner === 'image') {
        return { onCpu: true, resident, owner: state.owner };
    }
    if (otherOllamaModel) return { onCpu: true, resident, owner: state?.owner ?? null };

    // A failed state read in the middle of a leased session must not turn into
    // permission to evict its model. With no resident model reported there is
    // no reason to force CPU when the companion did answer authoritatively.
    if (!state && currentGpuLease()) return { onCpu: true, resident, owner: null };
    return { onCpu: false, resident, owner: state?.owner ?? null };
}

export class CpuEmbeddingUnavailableError extends Error {
    constructor(message: string, readonly cause?: unknown) {
        super(message);
        this.name = 'CpuEmbeddingUnavailableError';
    }
}

export interface LocalEmbeddingResult {
    vectors: number[][];
    /** What the node reported, when it reported anything. */
    tokens: number | null;
    /** True when the card was left alone and the work went to the processor. */
    onCpu: boolean;
}

/**
 * Embeds on the table's own node without taking the card from whoever has it.
 *
 * A question is twenty words and the model that answers it is 0.6B, but on a
 * full card Ollama makes room by evicting what is loaded — and what is loaded,
 * mid-session, is the twenty-two gigabyte model the pipeline is in the middle of
 * using. Measured on 2026-09-09: the eviction cost 29 seconds to reload the
 * weights, plus the KV cache of the run, which means re-reading the whole
 * transcript on the next turn.
 *
 * So when the node is already holding something else, the embedding asks for
 * `num_gpu: 0` and runs in system RAM. That is the trade this exists to make:
 * a few hundred milliseconds on the processor against half a minute of reloading
 * somebody else's model. With the card free — the final RAG batch, which unloads
 * first on purpose — nothing changes and the GPU does the work.
 *
 * Native `/api/embed` rather than the OpenAI-compatible route because `options`
 * only exists on the native one: the compatible endpoint has no way to say where
 * the work should run.
 */
export async function embedOnLocalNode(
    scope: AiScope,
    baseUrl: string,
    model: string,
    inputs: string[],
    execution: EmbeddingExecution = 'auto',
): Promise<LocalEmbeddingResult> {
    const companion = companionForNode(scope, baseUrl);
    const authHeaders = companion?.authHeaders ?? {};
    const placement = await shouldEmbedOnCpu(scope, baseUrl, model, authHeaders, execution);

    try {
        const response = await fetchWithoutDeadline(`${stripV1Suffix(baseUrl)}/api/embed`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...authHeaders },
            body: JSON.stringify({
                model,
                input: inputs,
                ...(placement.onCpu ? { options: { num_gpu: 0 } } : {}),
            }),
        });
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
        }
        const payload = await response.json() as { embeddings?: number[][]; prompt_eval_count?: number };
        const vectors = payload.embeddings ?? [];
        if (vectors.length !== inputs.length) {
            throw new Error(`EMBEDDING_COUNT_MISMATCH: ${vectors.length} vettori per ${inputs.length} testi`);
        }
        if (placement.onCpu) {
            const occupant = placement.resident?.join(', ') || placement.owner || 'lease di sessione';
            console.log(`[Embeddings] 🧮 ${inputs.length} su CPU: GPU preservata per ${occupant}`);
        }
        return {
            vectors,
            tokens: typeof payload.prompt_eval_count === 'number' ? payload.prompt_eval_count : null,
            onCpu: placement.onCpu,
        };
    } catch (cause) {
        if (placement.onCpu) {
            throw new CpuEmbeddingUnavailableError(
                `Embedding CPU non disponibile; fallback GPU vietato: ${(cause as Error).message}`,
                cause,
            );
        }
        throw cause;
    }
}

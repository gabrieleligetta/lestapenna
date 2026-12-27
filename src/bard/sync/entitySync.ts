/**
 * Shared helpers for the entity → RAG synchronization.
 *
 * Every per-entity sync file had the same batch skeleton copied
 * (chunks of 5 → generateBioBatch → finalize per element) and duplicated
 * its own RAG card builder between the single and the batch path.
 * The batch loop lives here; the builders stay in the per-entity files but in a
 * single copy each.
 */

import { generateBioBatch, BioEntityType } from '../bio';
import { handWrittenProse } from '../../services/descriptionOwnership';

export interface BatchBioItem<T> {
    entity: T;
    name: string;
    context: any;      // BioContext per generateBioBatch
    history: string;
}

/**
 * The DM's own words, when they wrote them: the bio to use instead of calling the AI at all.
 *
 * Hand-written prose is never rewritten by regeneration — the invariant the whole product
 * rests on. The single-entity paths for quest, monster, faction and artifact used to only pass
 * the manual text into the *prompt*, asking the model politely not to contradict it, and then
 * persisted whatever came back; a DM who hand-wrote a faction description and ran
 * `$faction … sync` lost it.
 *
 * The question itself — and why an empty value is not an answer to it — belongs to
 * `services/descriptionOwnership`, which the API reads from too. Two readers of one column
 * disagreeing about `''` is exactly how a name typed mid-session came to mean «hand-written,
 * and the hand wrote nothing».
 */
export const manualBioOverride = handWrittenProse;

/**
 * Shared batch loop: processes the dirty entities in groups of `batchSize`,
 * generates the bios in one AI call per group and invokes `finalize` for each
 * with the new bio (or the current description as a fallback).
 * Returns the number of entities processed.
 */
export async function syncDirtyInBatches<T>(
    dirty: T[],
    bioType: BioEntityType,
    buildInput: (entity: T) => BatchBioItem<T>,
    finalize: (entity: T, newBio: string) => Promise<void>,
    batchSize = 5
): Promise<number> {
    if (dirty.length === 0) return 0;

    for (let i = 0; i < dirty.length; i += batchSize) {
        const batch = dirty.slice(i, i + batchSize);
        const inputs = batch.map(buildInput);

        // Hand-written prose is never rewritten by AI regeneration: an entity whose caller
        // passed one skips the model entirely rather than being asked politely not to
        // contradict it. The loop has always honoured this correctly — what was broken for a
        // long time was upstream, where every call site read the column with `||` and so lost
        // a deliberately blank one before it ever arrived here.
        const toGenerate = inputs.filter(input => input.context.manualDescription === undefined);
        const results = toGenerate.length > 0 ? await generateBioBatch(bioType, toGenerate) : {};

        for (const input of inputs) {
            const newBio = input.context.manualDescription !== undefined
                ? input.context.manualDescription
                : (results[input.name] || input.context.currentDesc || '');
            await finalize(input.entity, newBio);
        }
    }

    return dirty.length;
}

/** Standard tail of every official RAG card. */
export const RAG_PRIORITY_FOOTER = `\n(This official record takes priority over earlier fragmentary information)`;

/**
 * Formats an entity's history for the bio prompt (the last 20 events).
 *
 * `(type=X)` rather than `[X]`: the batch bio prompt (bio.ts#generateBioBatch) wraps this string
 * inside a JSON payload and still asks for a JSON answer, and a model shown bracket-tagged text
 * right before that request kept transcribing the tags instead of answering in JSON — seen live
 * (glm-5.3-flash:cloud) on NPC/LOCATION/QUEST batches, the same failure already fixed once for the
 * Validator's own input formatting.
 */
export function formatHistoryEvents(history: Array<{ description: string; event_type: string }>): string {
    return history.map(h => `(type=${h.event_type}) ${h.description}`).slice(-20).join('\n');
}

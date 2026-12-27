/** The groups a batch can carry. `artifact_events` and `loot_removed` are never shown to the model. */
const BATCH_GROUPS = ['npc_events', 'character_events', 'world_events', 'artifact_events', 'loot', 'loot_removed', 'quests'] as const;

/**
 * What became of a validation batch.
 *
 * `unaccounted` is the number to watch: an entry the model neither kept nor skipped was dropped
 * without a reason. Above zero it deserves a warning; below zero the model split one entry in
 * two. Both sides count the same groups: the input used to leave `loot_removed` out while the
 * kept side counted it, and a session printed «20/18, filtered -2%» while three entries of 21
 * had in fact been dropped.
 */
export function validationTally(input: Record<string, unknown[] | undefined>, validated: Record<string, any>) {
    const count = (read: (group: typeof BATCH_GROUPS[number]) => number) =>
        BATCH_GROUPS.reduce((total, group) => total + read(group), 0);
    const given = count((group) => input[group]?.length ?? 0);
    const kept = count((group) => validated[group]?.keep?.length ?? 0);
    // Only where something was given: on an empty group a model writes «nothing to do» as a skip.
    const skipsOf = (group: typeof BATCH_GROUPS[number]): unknown[] => (input[group]?.length ? validated[group]?.skip ?? [] : []);
    const skipped = count((group) => skipsOf(group).length);
    const reasons = BATCH_GROUPS.flatMap((group) => skipsOf(group)
        .map((reason: unknown) => `${group}: ${typeof reason === 'string' ? reason : JSON.stringify(reason)}`));
    return { given, kept, skipped, unaccounted: given - kept - skipped, reasons };
}

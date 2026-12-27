/**
 * The bits the three legacy-storage scripts say the same way.
 *
 * Copy, verify and purge are separate commands precisely so that the dangerous
 * one is typed on purpose — but they walk the same tables, take the same
 * `--guild`, and a person running them in sequence should not have to read
 * three different reports to find the same number.
 */

/** `--guild <id>`, when one table is being dealt with rather than all of them. */
export function guildArgument(): string | undefined {
    const index = process.argv.indexOf('--guild');
    return index >= 0 ? process.argv[index + 1] : undefined;
}

/** The tables to walk, with the reason printed when there are none. */
export function targetGuilds(configured: string[]): string[] {
    const only = guildArgument();
    const guilds = only ? [only] : configured;

    if (guilds.length === 0) {
        console.log('Nessun tavolo ha uno storage proprio: non c\'è dove spostare niente.');
        console.log('Chi non ha ancora collegato un bucket va migrato dopo che lo ha fatto.');
    }
    return guilds;
}

/**
 * Runs the body per table, and keeps one table's failure from costing the rest.
 *
 * A sleeping MinIO or a revoked key is that table's problem. On an instance with
 * several, stopping the whole run for one of them would mean nobody's data ever
 * finishes moving.
 */
export async function forEachGuild(
    guilds: string[],
    body: (guildId: string) => Promise<void>,
    failures: string[],
): Promise<void> {
    for (const guildId of guilds) {
        console.log(`\n▸ ${guildId}`);
        try {
            await body(guildId);
        } catch (error) {
            console.error(`  ✗ ${(error as Error).message}`);
            failures.push(`${guildId}: ${(error as Error).message}`);
        }
    }
}

export function formatGb(bytes: number): string {
    return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

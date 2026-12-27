import { randomUUID } from 'crypto';
import { db } from '../db/client';
import { resourcePolicy } from './resourcePolicy';

function bump(guildId: string): void {
    db.prepare(`INSERT INTO archive_revision (guild_id, revision) VALUES (?, 1)
        ON CONFLICT(guild_id) DO UPDATE SET revision = revision + 1`).run(guildId);
}

export function archiveRevision(guildId: string): number {
    return (db.prepare('SELECT revision FROM archive_revision WHERE guild_id = ?')
        .get(guildId) as { revision: number } | undefined)?.revision ?? 0;
}

export function archiveHasWriters(guildId: string): boolean {
    return !!db.prepare('SELECT 1 FROM archive_operation WHERE guild_id = ? AND expires_at > ?')
        .get(guildId, Date.now());
}

/** Acquired before resolving the destination; cutover checks these same rows. */
export async function withArchiveOperation<T>(guildId: string | undefined, work: () => Promise<T>): Promise<T> {
    if (!guildId) return work();
    const id = randomUUID();
    db.transaction(() => {
        bump(guildId);
        db.prepare('INSERT INTO archive_operation (id, guild_id, expires_at) VALUES (?, ?, ?)')
            .run(id, guildId, Date.now() + resourcePolicy.leaseMs);
    })();
    const heartbeat = setInterval(() => {
        db.prepare('UPDATE archive_operation SET expires_at = ? WHERE id = ?')
            .run(Date.now() + resourcePolicy.leaseMs, id);
    }, Math.max(1, Math.floor(resourcePolicy.leaseMs / 3)));
    heartbeat.unref();
    try {
        return await work();
    } finally {
        clearInterval(heartbeat);
        db.transaction(() => {
            bump(guildId);
            db.prepare('DELETE FROM archive_operation WHERE id = ?').run(id);
        })();
    }
}

import { randomUUID } from 'crypto';
import { db } from '../db/client';
import { resourcePolicy } from './resourcePolicy';

/** One executor per change, shared by gateway and worker and renewed while alive. */
export async function withResourceChangeLease<T>(
    changeId: string,
    work: (ownsLease: () => boolean) => Promise<T>,
): Promise<T | null> {
    const owner = randomUUID();
    const acquired = db.prepare(`INSERT INTO resource_change_lease (change_id, owner, expires_at)
        VALUES (?, ?, ?) ON CONFLICT(change_id) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
        WHERE resource_change_lease.expires_at <= ?`)
        .run(changeId, owner, Date.now() + resourcePolicy.leaseMs, Date.now()).changes === 1;
    if (!acquired) return null;
    const ownsLease = () => !!db.prepare(`SELECT 1 FROM resource_change_lease
        WHERE change_id = ? AND owner = ? AND expires_at > ?`).get(changeId, owner, Date.now());
    const heartbeat = setInterval(() => {
        db.prepare('UPDATE resource_change_lease SET expires_at = ? WHERE change_id = ? AND owner = ?')
            .run(Date.now() + resourcePolicy.leaseMs, changeId, owner);
    }, Math.max(1, Math.floor(resourcePolicy.leaseMs / 3)));
    heartbeat.unref();
    try {
        return await work(ownsLease);
    } finally {
        clearInterval(heartbeat);
        db.prepare('DELETE FROM resource_change_lease WHERE change_id = ? AND owner = ?').run(changeId, owner);
    }
}

/**
 * 1013 — a credential remembers that it worked.
 *
 * `verify_status` is only the latest check, so an archive in use whose check hits a network
 * failure looks the same as one mistyped on the first day. The second may be overwritten in
 * place; doing that to the first would forget where the table's recordings are.
 *
 * Nothing says which existing rows ever worked, so all of them count as if they had.
 */
import type { Migration } from './runner';
import { addColumn, tableExists } from './helpers';

export const secretWorkedAt: Migration = {
    version: 1013,
    name: 'secret_worked_at',
    up(db) {
        if (!tableExists(db, 'tenant_secrets')) return;
        addColumn(db, 'tenant_secrets', 'worked_at', 'INTEGER');
        db.exec('UPDATE tenant_secrets SET worked_at = updated_at WHERE worked_at IS NULL');
    },
};

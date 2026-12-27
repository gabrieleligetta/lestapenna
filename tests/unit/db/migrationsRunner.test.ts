/**
 * The migration runner, on a database of its own: a step runs once, a database from the
 * retired system starts from the baseline, and a step that would leave a reference pointing
 * nowhere — or that throws — changes nothing at all.
 */
import Database from 'better-sqlite3';
import { runMigrations, currentVersion, type Migration } from '../../../src/db/migrations/runner';

function fresh(): Database.Database {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    return db;
}

const parent: Migration = {
    version: 1000,
    name: 'parent',
    up: (db) => db.exec('CREATE TABLE IF NOT EXISTS parent (id INTEGER PRIMARY KEY)'),
};
const child: Migration = {
    version: 1001,
    name: 'child',
    up: (db) => db.exec('CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id))'),
};

describe('runMigrations', () => {
    it('applies each step once and records the last one', () => {
        const db = fresh();
        expect(runMigrations(db, [child, parent])).toEqual([1000, 1001]);
        expect(currentVersion(db)).toBe(1001);
        expect(runMigrations(db, [parent, child])).toEqual([]);
    });

    it('treats a version from the retired system as a database before the baseline', () => {
        const db = fresh();
        db.pragma('user_version = 165');
        expect(runMigrations(db, [parent, child])).toEqual([1000, 1001]);
    });

    it('rolls back a step that leaves a broken reference, and keeps the version where it was', () => {
        const db = fresh();
        runMigrations(db, [parent, child]);
        const orphan: Migration = {
            version: 1002,
            name: 'orphan',
            up: (database) => database.exec('INSERT INTO child (id, parent_id) VALUES (1, 999)'),
        };
        expect(() => runMigrations(db, [parent, child, orphan])).toThrow(/broken references: child -> parent/);
        expect(currentVersion(db)).toBe(1001);
        expect(db.prepare('SELECT COUNT(*) AS n FROM child').get()).toEqual({ n: 0 });
        expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    });

    it('rolls back a step that throws halfway', () => {
        const db = fresh();
        runMigrations(db, [parent]);
        const half: Migration = {
            version: 1001,
            name: 'half',
            up: (database) => {
                database.exec('CREATE TABLE half (id INTEGER)');
                throw new Error('boom');
            },
        };
        expect(() => runMigrations(db, [parent, half])).toThrow('boom');
        expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'half'").get()).toBeUndefined();
        expect(currentVersion(db)).toBe(1000);
    });
});

/**
 * 1008 — an artifact's twin in the party inventory is linked by key.
 *
 * When the party holds an artifact, the inventory keeps a row for it too, and the two were
 * paired by name and nothing else: three joins (`lower(i.item_name) = lower(a.name)`) and the
 * ingestion that adds, drops or renames the twin. Measured on production: the artifact
 * «Cavallo d'Argento» and its twin «Equus Argenteus» had drifted apart, so the next session
 * mentioning the piece would have opened a second inventory row beside the first.
 *
 * `inventory.artifact_id` is the pair, filled by exact name — here for the rows already there,
 * by triggers for every row written later, from either side. Once set, it survives a rename of
 * either; a pair whose names had already diverged stays unlinked for a person to decide.
 */
import type { Migration } from './runner';
import { addColumn, addForeignKeys, tableExists } from './helpers';

const TWIN = (inventory: string, campaign: string, name: string) => `UPDATE inventory SET artifact_id = (
        SELECT a.id FROM artifacts a WHERE a.campaign_id = ${campaign} AND lower(a.name) = lower(${name}))
    WHERE ${inventory}`;

export const inventoryArtifactTwin: Migration = {
    version: 1008,
    name: 'inventory_artifact_twin',
    up(db) {
        if (!tableExists(db, 'inventory') || !tableExists(db, 'artifacts')) return;
        addColumn(db, 'inventory', 'artifact_id', 'INTEGER');
        addForeignKeys(db, 'inventory', [{ column: 'artifact_id', references: 'artifacts(id) ON DELETE SET NULL' }],
            { after: ['CREATE INDEX IF NOT EXISTS idx_inventory_artifact ON inventory (artifact_id)'] });

        db.exec(TWIN('artifact_id IS NULL', 'inventory.campaign_id', 'inventory.item_name'));

        // An item written or renamed while unpaired finds its artifact by name.
        db.exec(`CREATE TRIGGER IF NOT EXISTS trg_inventory_refs_insert AFTER INSERT ON inventory
            WHEN NEW.artifact_id IS NULL
            BEGIN ${TWIN('id = NEW.id', 'NEW.campaign_id', 'NEW.item_name')}; END`);
        db.exec(`CREATE TRIGGER IF NOT EXISTS trg_inventory_refs_update AFTER UPDATE OF item_name ON inventory
            WHEN NEW.artifact_id IS NULL AND NEW.item_name IS NOT OLD.item_name
            BEGIN ${TWIN('id = NEW.id', 'NEW.campaign_id', 'NEW.item_name')}; END`);
        // An artifact written or renamed finds its unpaired twin by name.
        for (const [suffix, event] of [['insert', 'INSERT'], ['update', 'UPDATE OF name']]) {
            db.exec(`CREATE TRIGGER IF NOT EXISTS trg_artifacts_twin_refs_${suffix} AFTER ${event} ON artifacts
                BEGIN UPDATE inventory SET artifact_id = NEW.id
                    WHERE campaign_id = NEW.campaign_id AND artifact_id IS NULL AND lower(item_name) = lower(NEW.name); END`);
        }
    },
};

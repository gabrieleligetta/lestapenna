import Database from 'better-sqlite3';

jest.mock('../../../src/db/client', () => {
    const Sqlite = require('better-sqlite3');
    const memory = new Sqlite(':memory:');
    memory.exec(`
        CREATE TABLE location_atlas (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            campaign_id INTEGER NOT NULL,
            macro_location TEXT NOT NULL,
            micro_location TEXT NOT NULL,
            description TEXT,
            last_updated DATETIME DEFAULT CURRENT_TIMESTAMP,
            rag_sync_needed INTEGER DEFAULT 0,
            first_session_id TEXT,
            last_updated_session_id TEXT,
            is_manual INTEGER DEFAULT 0,
            short_id TEXT,
            manual_description TEXT,
            UNIQUE(campaign_id, macro_location, micro_location)
        );
        CREATE UNIQUE INDEX idx_location_atlas_short_campaign ON location_atlas (campaign_id, lower(short_id));
    `);
    return { db: memory };
});

jest.mock('../../../src/db/repositories/CampaignRepository', () => ({
    campaignRepository: { getCampaignLocationById: jest.fn() }
}));

import { locationRepository } from '../../../src/db/repositories/LocationRepository';
import { db } from '../../../src/db/client';
import { seedPlace } from '../../fixtures/entities';

const provenance = () => db
    .prepare('SELECT first_session_id, last_updated_session_id FROM location_atlas WHERE macro_location = ?')
    .get('Pestum') as { first_session_id: string | null; last_updated_session_id: string | null };

describe('location_atlas session provenance', () => {
    it('keeps the last session that touched an entry when a sessionless sync rewrites it', () => {
        seedPlace(2, 'Pestum', 'Nosocomio', 'Prima descrizione.', 'session-20');
        expect(provenance()).toEqual({ first_session_id: 'session-20', last_updated_session_id: 'session-20' });

        // What syncAllDirtyAtlas does: same row, regenerated bio, no session of its own.
        seedPlace(2, 'Pestum', 'Nosocomio', 'Descrizione rigenerata dal sync RAG.');

        expect(provenance()).toEqual({ first_session_id: 'session-20', last_updated_session_id: 'session-20' });
    });

    it('lets a later session take over the column', () => {
        seedPlace(2, 'Pestum', 'Nosocomio', 'Aggiornata dalla sessione dopo.', 'session-21');
        expect(provenance().last_updated_session_id).toBe('session-21');
    });
});

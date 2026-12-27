
/**
 * The inventory sync goes through `ingestEntitySnapshot` (a single card per
 * item), no longer through `ingestGenericEvent`: the test asserted on the mock of the
 * old function, which was never called, and read `calls[0]` of an
 * empty array.
 *
 * It drives the batch pass, which is now the only pass. The single-entity
 * `syncInventoryEntryIfNeeded` it used to call had no caller in the application at all — and
 * an unreachable path is exactly where the two halves of this layer drifted apart over what
 * an empty `manual_description` means.
 */
import { syncAllDirtyInventory } from '../../../../src/bard/sync/inventory';
import * as db from '../../../../src/db';
import * as rag from '../../../../src/bard/rag';

// Mocks
jest.mock('../../../../src/db');
jest.mock('../../../../src/bard/rag');

describe('Inventory Optimization', () => {
    const mockDb = db as jest.Mocked<typeof db>;
    const mockRag = rag as jest.Mocked<typeof rag>;

    beforeEach(() => {
        jest.clearAllMocks();
    });

    test('should NOT generate bio for standard items (Currency/Standard)', async () => {
        // Setup standard item
        mockDb.getDirtyInventoryItems.mockReturnValue([{
            id: 1,
            item_name: '450 mo',
            quantity: 450,
            rag_sync_needed: 1,
            campaign_id: 1,
            acquired_at: Date.now(),
            last_updated: Date.now(),
            session_id: 's1',
            is_manual: 0
        }] as any);

        // Mock Artifact check to return null (not an artifact)
        mockDb.findArtifactByName.mockReturnValue(null);

        await syncAllDirtyInventory(1);

        // No bio generation: the inventory sync no longer imports
        // generateBio, so it is enough to look at what ends up in the RAG.
        expect(mockRag.ingestEntitySnapshot).toHaveBeenCalled();
        const ragContent = mockRag.ingestEntitySnapshot.mock.calls[0][2];

        // Should use default description
        expect(ragContent).toContain("Oggetto standard dell'inventario");
        expect(ragContent).not.toContain("LEGGENDA:");
    });

    test('should link to Artifact if item is an Artifact', async () => {
        // Setup item that is also an artifact
        mockDb.getDirtyInventoryItems.mockReturnValue([{
            id: 2,
            // The pairing is the key, kept by the triggers of migration 1008.
            artifact_id: 10,
            item_name: 'Anello del Potere',
            quantity: 1,
            rag_sync_needed: 1,
            campaign_id: 1,
            acquired_at: Date.now(),
            last_updated: Date.now(),
            session_id: 's1',
            is_manual: 0
        }] as any);

        await syncAllDirtyInventory(1);

        const ragContent = mockRag.ingestEntitySnapshot.mock.calls[0][2];

        // Should contain link to artifact
        expect(ragContent).toContain("IDENTIFICATION: This item is a known Artifact");
        expect(ragContent).toContain("[[OFFICIAL ARTIFACT RECORD: Anello del Potere]]");
    });
});

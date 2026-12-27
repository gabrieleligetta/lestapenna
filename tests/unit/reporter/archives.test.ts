/**
 * Re-archiving a session that has already been archived.
 *
 * A regeneration is not automatically an improvement. The raw transcript is
 * rebuilt from a database column that retention is entitled to have emptied, so
 * a re-run of an old session produces a file of placeholders — and uploading it
 * is what destroys the good copy. It happened: 189 KB down to 42 KB, and the
 * only surviving full version was on a bucket that was one click from being
 * dropped.
 */

const uploadToArchive = jest.fn().mockResolvedValue('ok');
const archivedObjectSize = jest.fn().mockResolvedValue(null);
jest.mock('../../../src/services/backup', () => ({
    uploadToArchive: (...args: unknown[]) => uploadToArchive(...args),
    archivedObjectSize: (...args: unknown[]) => archivedObjectSize(...args),
    transcriptKey: (sessionId: string, fileName: string) => `transcripts/${sessionId}/${fileName}`,
}));

const rows = [{ user_id: 'u1', timestamp: 1, transcription_text: 'una riga' }];
jest.mock('../../../src/db', () => ({
    getSessionTranscript: () => rows,
    getSessionNotes: () => [],
    getSessionStartTime: () => 0,
    db: { prepare: () => ({ get: () => ({ n: 1, raw_transcription_text: 'grezzo' }) }) },
}));

jest.mock('../../../src/utils/transcript', () => ({
    processChronologicalSession: () => ({ formattedText: 'testo ricostruito, corto' }),
}));

import * as fs from 'fs';
import * as path from 'path';

import { archiveSessionTranscripts, TranscriptArchiveUnavailableError } from '../../../src/reporter/archives';

const uploadedNames = () => uploadToArchive.mock.calls.map(call => call[1]);

beforeEach(() => {
    uploadToArchive.mockClear();
    archivedObjectSize.mockReset().mockResolvedValue(null);
    delete process.env.STORAGE_DRY_RUN;
    delete process.env.DISABLE_CLOUD_ARCHIVE;
});

// The generated files are the caller's to delete once the email is out; a test
// that stops at the archive step has to clean up after itself.
afterAll(() => {
    for (const name of fs.existsSync('temp_emails') ? fs.readdirSync('temp_emails') : []) {
        if (name.startsWith('sessione-storage-')) fs.unlinkSync(path.join('temp_emails', name));
    }
});

describe('archiving a session transcript', () => {
    it('uploads everything the first time, when there is nothing to lose', async () => {
        await archiveSessionTranscripts('sessione-nuova', 1, 'il riassunto');

        expect(uploadedNames()).toEqual(
            expect.arrayContaining(['transcript_cleaned.txt', 'transcript_raw.txt', 'summary_narrative.txt']),
        );
    });

    it('keeps the archived copy rather than replacing it with a shorter rebuild', async () => {
        // What the bucket holds is longer than what this run would write: the
        // rebuild is missing the raw text retention has already cleared.
        archivedObjectSize.mockResolvedValue(189_380);

        await archiveSessionTranscripts('sessione-vecchia', 1, 'il riassunto');

        expect(uploadToArchive).not.toHaveBeenCalled();
    });

    it('still writes when the rebuild is at least as long as what is stored', async () => {
        archivedObjectSize.mockResolvedValue(3);

        await archiveSessionTranscripts('sessione-cresciuta', 1);

        expect(uploadedNames()).toEqual(
            expect.arrayContaining(['transcript_cleaned.txt', 'transcript_raw.txt']),
        );
    });

    it('fails finalization retryably when the configured archive rejects an upload', async () => {
        uploadToArchive.mockRejectedValueOnce(new Error('S3 unavailable'));

        await expect(archiveSessionTranscripts('sessione-storage-ko', 1))
            .rejects.toBeInstanceOf(TranscriptArchiveUnavailableError);
    });

    it('treats a null upload result as a retryable archive failure', async () => {
        uploadToArchive.mockResolvedValueOnce(null);

        await expect(archiveSessionTranscripts('sessione-storage-null', 1))
            .rejects.toBeInstanceOf(TranscriptArchiveUnavailableError);
    });
});

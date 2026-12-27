/**
 * The master has to be somewhere before the stems may go.
 *
 * The janitor mixes precisely in order to earn the right to delete the raw
 * per-speaker audio afterwards — «the recap is the reason the audio was
 * collected, and deleting the stems before producing it would destroy the thing
 * the table consented to», as `pruneExpiredRawAudio` puts it. That bargain only
 * holds if a mix that was never stored counts as a failed mix.
 *
 * It stopped holding on this branch: under BYOB `uploadToOracle` answers `null`
 * for a table with no storage of its own, and the mixer discarded the answer. A
 * legacy table that had not migrated yet would have had its stems pruned and no
 * master to show for them — precisely in the window this branch creates.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const RECORDINGS = fs.mkdtempSync(path.join(os.tmpdir(), 'mixer-rec-'));
const MIXED = fs.mkdtempSync(path.join(os.tmpdir(), 'mixer-out-'));
// Before the config module reads them, which it does on first require below.
process.env.RECORDINGS_DIR = RECORDINGS;
process.env.MIXED_SESSIONS_DIR = MIXED;

const uploadToOracle = jest.fn();
jest.mock('../../../src/services/backup', () => ({
    uploadToOracle: (...args: unknown[]) => uploadToOracle(...args),
    downloadFromOracle: jest.fn().mockResolvedValue(false),
    deleteFromOracle: jest.fn().mockResolvedValue(true),
}));

/**
 * ffmpeg is not the subject: it writes whatever file it was told to write.
 *
 * The output path is the last argument, except that both call sites end with
 * `-y`. Getting that wrong makes every mix fail with «no stems were created»,
 * which is a plausible-looking failure that has nothing to do with the subject.
 */
jest.mock('../../../src/utils/ffmpeg', () => ({
    runFfmpeg: jest.fn(async (args: string[]) => {
        const last = args[args.length - 1];
        fs.writeFileSync(last === '-y' ? args[args.length - 2] : last, Buffer.alloc(4096));
    }),
}));

const { wipeDatabase } = require('../../../src/db/maintenance');
const { campaignRepository } = require('../../../src/db/repositories/CampaignRepository');
const { sessionRepository } = require('../../../src/db/repositories/SessionRepository');
const { addRecording } = require('../../../src/db');
const { mixSessionAudio } = require('../../../src/services/sessionMixer');

const GUILD = 'gilda-mixer';
const SESSION = 'sessione-mixer';

beforeEach(() => {
    jest.clearAllMocks();
    wipeDatabase();

    const campaignId = campaignRepository.createCampaign(GUILD, 'Tavolo');
    sessionRepository.createSession(SESSION, GUILD, campaignId);

    // Two speakers, big enough not to be discarded as corrupt (< 1 KiB).
    for (const [index, name] of ['uno-1.flac', 'due-2.flac'].entries()) {
        fs.writeFileSync(path.join(RECORDINGS, name), Buffer.alloc(4096));
        addRecording(SESSION, name, path.join(RECORDINGS, name), `utente-${index}`, index + 1);
    }
});

afterAll(() => {
    fs.rmSync(RECORDINGS, { recursive: true, force: true });
    fs.rmSync(MIXED, { recursive: true, force: true });
});

describe('mixSessionAudio', () => {
    it('fails when the master could not be stored', async () => {
        // `null` is what a table with no storage of its own gets back. Returning
        // normally here is what let the janitor delete the stems next.
        uploadToOracle.mockResolvedValue(null);

        await expect(mixSessionAudio(SESSION, true)).rejects.toThrow('MASTER_UPLOAD_FAILED');
    });

    it('succeeds when it was stored', async () => {
        uploadToOracle.mockResolvedValue('session_sessione-mixer_master.ogg');

        await expect(mixSessionAudio(SESSION, true)).resolves.toContain('_master.ogg');
        expect(uploadToOracle).toHaveBeenCalledWith(
            expect.stringContaining('_master.ogg'),
            expect.stringContaining('_master.ogg'),
            SESSION,
        );
    });

    it('lets the table\'s own bucket name the key, rather than building a flat one', async () => {
        // A hand-built `recordings/{sessionId}/…` made the master the one
        // durable artifact of a session that did not say whose it was.
        uploadToOracle.mockResolvedValue('ok');

        await mixSessionAudio(SESSION, true);

        expect(uploadToOracle.mock.calls[0]).toHaveLength(3); // no customKey
    });
});

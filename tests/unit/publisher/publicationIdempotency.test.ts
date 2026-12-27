/**
 * A recap is a sequence of Discord messages, and a crash in the middle of it
 * used to mean the whole sequence again on the next attempt: the table read the
 * chronicle twice. Each block is now prepared in SQLite before it is sent, so a
 * retry resumes at the first block that never made it.
 */

import { db, campaignRepository, sessionRepository, sessionLifecycleRepository } from '../../../src/db';
import { publishSummary } from '../../../src/publisher/discord';

const client = { channels: { fetch: jest.fn().mockRejectedValue(new Error('no summary channel')) } } as never;

function fakeChannel(send: jest.Mock) {
    return { id: 'channel-1', guild: { id: 'publication-guild' }, send } as never;
}

describe('resumable Discord publication', () => {
    const guildId = `publication-guild-${process.pid}`;
    const sessionId = `publication-session-${process.pid}`;
    let campaignId: number;

    beforeAll(() => {
        campaignId = campaignRepository.createCampaign(guildId, 'Publication ledger');
        sessionRepository.createSession(sessionId, guildId, campaignId);
    });

    afterAll(() => {
        db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
        db.prepare('DELETE FROM campaigns WHERE id = ?').run(campaignId);
    });

    const publish = (send: jest.Mock) => publishSummary(
        client, sessionId, ['The bridge fell'], fakeChannel(send), false, 'The bridge',
        undefined, undefined, undefined, 'A long and quiet crossing.',
    );

    it('resends only the blocks that never reached Discord', async () => {
        let sent = 0;
        const failing = jest.fn().mockImplementation(async () => {
            sent += 1;
            if (sent === 3) throw new Error('Missing Access');
            return { id: `message-${sent}` };
        });

        await expect(publish(failing)).rejects.toThrow('Missing Access');
        const deliveredFirst = failing.mock.calls.length;
        expect(deliveredFirst).toBe(3);

        const succeeding = jest.fn().mockImplementation(async () => ({ id: 'message-retry' }));
        await publish(succeeding);

        // The two blocks Discord accepted are not repeated; the one that failed
        // is, and so is every block the first attempt never reached.
        const resentPayloads = succeeding.mock.calls.map(call => JSON.stringify(call[0]));
        const firstBlocks = failing.mock.calls.slice(0, 2).map(call => JSON.stringify(call[0]));
        for (const already of firstBlocks) {
            expect(resentPayloads.some(payload => payload.includes(JSON.parse(already).content))).toBe(false);
        }
        expect(sessionLifecycleRepository.getPublicationMessage(sessionId, '000-header')).toMatchObject({
            status: 'SENT', messageId: 'message-1',
        });
    });

    it('adopts a message that reached Discord before the crash instead of resending it', async () => {
        const orphanSession = `${sessionId}-orphan`;
        sessionRepository.createSession(orphanSession, guildId, campaignId);
        const send = jest.fn().mockResolvedValue({ id: 'message-new' });
        const alreadyThere = { id: 'message-before-the-crash', content: '', embeds: [] as unknown[] };
        const messages = {
            fetch: jest.fn().mockResolvedValue({
                find: (predicate: (m: typeof alreadyThere) => boolean) =>
                    (predicate(alreadyThere) ? alreadyThere : undefined),
            }),
        };
        const channel = { id: 'channel-1', guild: { id: 'publication-guild' }, send, messages } as never;

        // What the previous process left behind: accepted by Discord, never
        // recorded here.
        const prepared = sessionLifecycleRepository.preparePublicationMessage(
            orphanSession, '000-header', 'channel-1', JSON.stringify({ content: 'anything' }),
        );
        sessionLifecycleRepository.markPublicationSending(orphanSession, '000-header');
        alreadyThere.content = JSON.parse(prepared.payloadJson).content;

        await publishSummary(
            client, orphanSession, [], channel, false, undefined, undefined, undefined, undefined, undefined,
        );

        expect(sessionLifecycleRepository.getPublicationMessage(orphanSession, '000-header')).toMatchObject({
            status: 'SENT', messageId: 'message-before-the-crash',
        });
        expect(send.mock.calls.map(call => call[0].content)).not.toContain(alreadyThere.content);
        db.prepare('DELETE FROM sessions WHERE session_id = ?').run(orphanSession);
    });

    it('keeps the session number it already assigned across a retry', () => {
        const numbers = db.prepare('SELECT session_number FROM sessions WHERE session_id = ?')
            .get(sessionId) as { session_number: number | null };
        expect(numbers.session_number).toBe(1);
    });
});

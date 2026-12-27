import { db, campaignRepository, sessionRepository, sessionLifecycleRepository } from '../../../src/db';

describe('durable session lifecycle checkpoints', () => {
    const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const guildId = `lifecycle-guild-${suffix}`;
    const firstSession = `lifecycle-a-${suffix}`;
    const secondSession = `lifecycle-b-${suffix}`;
    let campaignId: number;

    beforeAll(() => {
        campaignId = campaignRepository.createCampaign(guildId, 'Lifecycle checkpoints');
        sessionRepository.createSession(firstSession, guildId, campaignId);
        sessionRepository.createSession(secondSession, guildId, campaignId);
    });

    afterAll(() => {
        db.prepare('DELETE FROM sessions WHERE session_id IN (?, ?)').run(firstSession, secondSession);
        db.prepare('DELETE FROM campaigns WHERE id = ?').run(campaignId);
    });

    it('persists attempts but never reopens a completed step', () => {
        sessionLifecycleRepository.beginStep(firstSession, 'SUMMARY_READY');
        sessionLifecycleRepository.failStep(firstSession, 'SUMMARY_READY', new Error('temporary'), true);
        sessionLifecycleRepository.beginStep(firstSession, 'SUMMARY_READY');
        sessionLifecycleRepository.completeStep(firstSession, 'SUMMARY_READY', { cached: true });
        sessionLifecycleRepository.beginStep(firstSession, 'SUMMARY_READY');

        expect(sessionLifecycleRepository.getStep(firstSession, 'SUMMARY_READY')).toMatchObject({
            status: 'COMPLETED', attemptCount: 2, metadata: { cached: true },
        });
    });

    it('freezes each Discord block payload and stable nonce at first preparation', () => {
        const first = sessionLifecycleRepository.preparePublicationMessage(
            firstSession, 'header', 'channel-1', JSON.stringify({ content: 'first' }),
        );
        const retried = sessionLifecycleRepository.preparePublicationMessage(
            firstSession, 'header', 'channel-2', JSON.stringify({ content: 'changed' }),
        );

        expect(retried).toEqual(first);
        expect(retried.nonce).toMatch(/^\d{1,19}$/);
        sessionLifecycleRepository.markPublicationSent(firstSession, 'header', 'message-1');
        expect(sessionLifecycleRepository.getPublicationMessage(firstSession, 'header')).toMatchObject({
            status: 'SENT', messageId: 'message-1', channelId: 'channel-1',
            payloadJson: JSON.stringify({ content: 'first' }),
        });
    });

    it('allocates one monotonic number per session and reuses it on retries', () => {
        const firstNumber = sessionLifecycleRepository.assignSessionNumber(firstSession, campaignId);
        const retriedNumber = sessionLifecycleRepository.assignSessionNumber(firstSession, campaignId);
        const secondNumber = sessionLifecycleRepository.assignSessionNumber(secondSession, campaignId);

        expect(retriedNumber).toBe(firstNumber);
        expect(secondNumber).toBe(firstNumber + 1);
    });

});

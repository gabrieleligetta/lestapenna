/**
 * `/pausa` and `/riprendi` are one command that reads its own name.
 *
 * The happy path is already walked end to end by `tests/e2e/commands/session_flow.test.ts`,
 * which pauses and resumes inside a real session. What had no test at all is the half a
 * confused table actually meets: asking to resume something that is already recording, or to
 * pause something already paused. Those branches decide whether the recorder is touched, and
 * touching it in the wrong state is how an evening loses its audio.
 *
 * The names matter as much as the behaviour. One file answers to four of them, and `execute`
 * branches on `ctx.commandName`: a name that falls through neither branch does nothing and
 * says nothing, which is the silent failure this pins shut.
 */
const isRecordingPaused = jest.fn();
const pauseRecording = jest.fn();
const resumeRecording = jest.fn();
jest.mock('../../../src/services/recorder', () => ({
    isRecordingPaused: (...args: unknown[]) => isRecordingPaused(...args),
    pauseRecording: (...args: unknown[]) => pauseRecording(...args),
    resumeRecording: (...args: unknown[]) => resumeRecording(...args),
}));

const getActiveSession = jest.fn(async () => 'sess-1' as string | undefined);
jest.mock('../../../src/state/sessionState', () => ({
    getActiveSession: (...args: unknown[]) => getActiveSession(...(args as [])),
}));

jest.mock('../../../src/commands/utils/sessionScope', () => ({
    assertSessionWrite: jest.fn(async () => true),
}));

import { pauseCommand } from '../../../src/commands/sessions/pause';
import { CommandContext } from '../../../src/commands/types';
import { t } from '../../../src/i18n';

const GUILD = 'guild-1';

function context(commandName: string): { ctx: CommandContext; reply: jest.Mock } {
    const reply = jest.fn().mockResolvedValue(undefined);
    const ctx = {
        locale: 'it' as const,
        commandName,
        message: { reply, guild: { id: GUILD }, author: { id: 'u1' } } as never,
        args: [],
        guildId: GUILD,
        activeCampaign: null,
        client: {} as never,
        dispatcher: {} as never,
    };
    return { ctx, reply };
}

describe('pausing and resuming a recording', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        getActiveSession.mockResolvedValue('sess-1');
    });

    it('resumes under the name an Italian table types', async () => {
        isRecordingPaused.mockReturnValue(true);
        const { ctx, reply } = context('riprendi');

        await pauseCommand.execute(ctx);

        expect(resumeRecording).toHaveBeenCalledWith(GUILD);
        expect(reply).toHaveBeenCalledWith(t('it', 'session.resumed'));
    });

    it('resumes under the name Discord publishes in English', async () => {
        isRecordingPaused.mockReturnValue(true);
        const { ctx } = context('resume');

        await pauseCommand.execute(ctx);

        expect(resumeRecording).toHaveBeenCalledWith(GUILD);
    });

    it('refuses to resume a recording that was never paused', async () => {
        isRecordingPaused.mockReturnValue(false);
        const { ctx, reply } = context('riprendi');

        await pauseCommand.execute(ctx);

        expect(resumeRecording).not.toHaveBeenCalled();
        expect(reply).toHaveBeenCalledWith(t('it', 'session.alreadyRecording'));
    });

    it('refuses to pause a recording already paused', async () => {
        // Not cosmetic: `pauseRecording` destroys the opus stream and the decoder, and doing
        // that twice is how a resume comes back to a connection with nothing behind it.
        isRecordingPaused.mockReturnValue(true);
        const { ctx, reply } = context('pausa');

        await pauseCommand.execute(ctx);

        expect(pauseRecording).not.toHaveBeenCalled();
        expect(reply).toHaveBeenCalledWith(t('it', 'session.alreadyPaused'));
    });

    it('pauses a recording that is running', async () => {
        isRecordingPaused.mockReturnValue(false);
        const { ctx, reply } = context('pausa');

        await pauseCommand.execute(ctx);

        expect(pauseRecording).toHaveBeenCalledWith(GUILD);
        expect(reply).toHaveBeenCalledWith(t('it', 'session.paused'));
    });

    it('touches nothing when there is no session to pause', async () => {
        getActiveSession.mockResolvedValue(undefined);
        const { ctx, reply } = context('pausa');

        await pauseCommand.execute(ctx);

        expect(pauseRecording).not.toHaveBeenCalled();
        expect(resumeRecording).not.toHaveBeenCalled();
        expect(reply).toHaveBeenCalledWith(t('it', 'session.noActive'));
    });

    it('answers to every name it is registered under', async () => {
        // `execute` branches on the literal name, so a name in `aliases` that neither branch
        // mentions would reach the end of the function and return in silence — no recorder
        // call, no reply, nothing in the log to say why.
        isRecordingPaused.mockReturnValue(false);

        for (const name of [pauseCommand.name, ...pauseCommand.aliases]) {
            jest.clearAllMocks();
            isRecordingPaused.mockReturnValue(name === 'riprendi' || name === 'resume');
            const { ctx, reply } = context(name);

            await pauseCommand.execute(ctx);

            expect(reply).toHaveBeenCalled();
        }
    });
});

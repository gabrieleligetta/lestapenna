import { listWakeMethods, wakeMethod } from '../../../src/services/wake';

/**
 * A method can be right for one self-hoster and wrong to suggest to everybody.
 * Leaving it out of the list is not the same as removing it, and the difference
 * is what these tests hold: it still resolves, so a table configured for it is
 * still woken by it.
 */
describe('opt-in wake methods', () => {
    const previous = process.env.WAKE_METHODS_OPT_IN;

    afterEach(() => {
        if (previous === undefined) delete process.env.WAKE_METHODS_OPT_IN;
        else process.env.WAKE_METHODS_OPT_IN = previous;
    });

    it('leaves the router method out of the list by default', () => {
        delete process.env.WAKE_METHODS_OPT_IN;
        const ids = listWakeMethods().map(method => method.id);

        expect(ids).toContain('udp');
        expect(ids).not.toContain('iliadbox');
    });

    it('still resolves it, so an existing table keeps being woken', () => {
        delete process.env.WAKE_METHODS_OPT_IN;

        expect(wakeMethod('iliadbox')).not.toBeNull();
        expect(wakeMethod('iliadbox')?.send).toBeInstanceOf(Function);
    });

    it('puts it back when the host asks for it by name', () => {
        process.env.WAKE_METHODS_OPT_IN = 'iliadbox';

        expect(listWakeMethods().map(method => method.id)).toContain('iliadbox');
    });

    it('reads the variable on every call, not once at import', () => {
        // Otherwise the only way to change it would be restarting the process,
        // and the test above would pass for the wrong reason.
        process.env.WAKE_METHODS_OPT_IN = '';
        expect(listWakeMethods().map(method => method.id)).not.toContain('iliadbox');

        process.env.WAKE_METHODS_OPT_IN = ' iliadbox , something-else ';
        expect(listWakeMethods().map(method => method.id)).toContain('iliadbox');
    });
});

/**
 * A session is summarised in one context or not at all.
 *
 * Acts and the fragmented/reduced agent paths used to answer a session that did not fit with a
 * worse extraction presented as a normal one. Now the run stops, and the message carries the
 * numbers a table needs to pick a model that fits.
 */
import { assertFitsOneCall, SessionTooLargeError } from '../../../src/bard/agent/summaryAgents';

const session = 'parola '.repeat(20_000);

describe('one context or an error', () => {
    it('lets a session through when the measured window holds it', () => {
        expect(() => assertFitsOneCall('Analista', 'ollama', 'qwen', 262_144, [session])).not.toThrow();
    });

    it('stops a session the measured window cannot hold, naming the numbers and the model', () => {
        let error: unknown;
        try { assertFitsOneCall('Analista', 'ollama', 'qwen-small', 8_192, [session]); } catch (e) { error = e; }
        expect(error).toBeInstanceOf(SessionTooLargeError);
        expect((error as SessionTooLargeError).availableTokens).toBe(Math.floor(8_192 * 0.9));
        expect((error as Error).message).toMatch(/qwen-small/);
        expect((error as Error).message).toMatch(/larger context window/);
    });

    it('does not second-guess a paid provider, whose window is not measured here', () => {
        expect(() => assertFitsOneCall('Analista', 'gemini', 'gemini-3.8-flash', 8_192, [session])).not.toThrow();
    });
});

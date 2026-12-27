/**
 * `answer` is declared like the tools, typed from the run's output schema.
 *
 * Without it the model learnt the result's shape from prose and the schema was checked after the
 * fact: on the session 22 replay four of five phases failed their first script on a key name.
 */
import { answerStub, schemaToTs } from '../../../src/bard/agent/codeMode';
import { COVERAGE_VERDICT_SCHEMA } from '../../../src/bard/agent/outputSchemas';

describe('the answer() stub', () => {
    it('names the required keys plainly and marks the optional ones', () => {
        const ts = schemaToTs({
            type: 'object',
            properties: { decisions: { type: 'array', items: { type: 'object', properties: { description: { type: 'string' }, note: { type: 'string' } }, required: ['description'] } } },
            required: ['decisions'],
        });
        expect(ts).toContain('decisions: Array<');
        expect(ts).toContain('description: string;');
        expect(ts).toContain('note?: string;');
    });

    it('spells enums as the literal values the check accepts', () => {
        expect(schemaToTs({ type: 'string', enum: ['added', 'not_in_game'] })).toBe('"added" | "not_in_game"');
    });

    it('declares answer() with the coverage verdict shape the model kept renaming', () => {
        const stub = answerStub(COVERAGE_VERDICT_SCHEMA);
        expect(stub).toContain('declare function answer(result: {');
        expect(stub).toContain('verdicts: Array<');
        expect(stub).toContain('"added" | "already_covered" | "not_in_game"');
    });

    it('falls back to any when the run has no schema', () => {
        expect(answerStub(undefined)).toContain('answer(result: any)');
    });
});

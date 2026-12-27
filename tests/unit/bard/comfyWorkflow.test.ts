/**
 * The graph sent to a table's own ComfyUI.
 *
 * It is built here and read there, by an installation nobody in this repository
 * can try — so what is checked is the part that would be wrong *silently*: an
 * aspect the model was never trained on comes back with two heads rather than an
 * error, and a reply parsed too eagerly turns a still-running job into a failure
 * (or, missed entirely, into a poll that never ends).
 */

import { buildComfyGraph, firstImageOf } from '../../../src/bard/llm/comfyWorkflow';

describe('the workflow sent to the table\'s ComfyUI', () => {
    const base = { checkpoint: 'sd_xl_base_1.0.safetensors', prompt: 'un nano con la barba rossa', quality: 'medium' as const };

    it('asks for sizes the diffusion family was trained on', () => {
        // Not the OpenAI buckets: 1024x1536 is outside what an SDXL saw, and it
        // answers with duplicated limbs instead of a complaint.
        const sizeOf = (shape: 'portrait' | 'landscape' | 'square') =>
            (buildComfyGraph({ ...base, shape })['4'] as any).inputs;

        expect(sizeOf('portrait')).toMatchObject({ width: 832, height: 1216 });
        expect(sizeOf('landscape')).toMatchObject({ width: 1216, height: 832 });
        expect(sizeOf('square')).toMatchObject({ width: 1024, height: 1024 });
    });

    it('spends more steps when asked for more quality', () => {
        const stepsOf = (quality: 'low' | 'medium' | 'high') =>
            (buildComfyGraph({ ...base, quality, shape: 'portrait' })['5'] as any).inputs.steps;

        expect(stepsOf('low')).toBeLessThan(stepsOf('medium'));
        expect(stepsOf('medium')).toBeLessThan(stepsOf('high'));
    });

    it('draws a new seed each time, and keeps the one it is given', () => {
        // A fixed seed is what makes «the same again, but…» mean anything.
        const graph = (seed?: number) => (buildComfyGraph({ ...base, shape: 'portrait', seed })['5'] as any).inputs.seed;

        expect(graph(1234)).toBe(1234);
        const seeds = new Set([graph(), graph(), graph()]);
        expect(seeds.size).toBeGreaterThan(1);
    });

    it('names the checkpoint that machine holds, not the id the person picked', () => {
        // The id fills the select; the filename is what that disk calls it, and
        // only the machine knows the mapping.
        expect((buildComfyGraph({ ...base, shape: 'square' })['1'] as any).inputs.ckpt_name)
            .toBe('sd_xl_base_1.0.safetensors');
    });

    it('finds the finished picture wherever the graph saved it', () => {
        const history = {
            'p1': { outputs: { '7': { images: [{ filename: 'lestapenna_00001_.png', subfolder: '', type: 'output' }] } } },
        };
        expect(firstImageOf(history, 'p1')).toEqual({
            filename: 'lestapenna_00001_.png', subfolder: '', type: 'output',
        });
    });

    it('says nothing is there yet rather than inventing a filename', () => {
        // Both shapes of «not yet»: no entry at all, and an entry still running.
        expect(firstImageOf({}, 'p1')).toBeNull();
        expect(firstImageOf({ 'p1': { status: { completed: false } } }, 'p1')).toBeNull();
        expect(firstImageOf({ 'p1': { outputs: { '7': {} } } }, 'p1')).toBeNull();
    });
});

/**
 * A portrait waits out a busy provider, exactly as a scene does.
 *
 * It used to fail at attempt zero on the first 503, and the reasoning for that was
 * sound when it was written: a portrait may buy an appearance analysis before the
 * picture, and re-running it would have bought that analysis twice. What changed is
 * that the analysis stopped trusting the request — `analyseMissingCast` asks the
 * database whether the dossier it would write already exists — so a second attempt
 * skips it instead of repeating it.
 *
 * The cost of leaving it off only showed on a bad day, and then showed completely:
 * on an afternoon when the image model answered 503 to everything, a portrait was
 * impossible, while a scene that differs in nothing that touches money waited the
 * same outage out.
 */

import { ImageGenerationService } from '../../../src/api/campaigns/imageGeneration.service';
import { ScenesService } from '../../../src/api/campaigns/scenes.service';

/** The flags are plain class fields: they touch none of the dependencies. */
const portrait = new ImageGenerationService({} as never, {} as never, {} as never, {} as never);
const scene = new ScenesService({} as never, {} as never);

describe('what an image job is allowed to survive', () => {
    it('parks a portrait whose provider was not there', () => {
        expect(portrait.retryOnTransient).toBe(true);
    });

    it('claims the resume that earns the retry, because both paid stages are safe twice', () => {
        // The appearance analyses are skipped once their dossier exists, and the
        // picture is last and pays once. buildPortraitPrompt between them buys
        // nothing: it answers usedTextCall false on every path.
        expect(portrait.rerunsWithoutRepaying).toBe(true);
    });

    it('makes the same two claims a scene makes, since they differ in nothing that costs', () => {
        expect(portrait.retryOnTransient).toBe(scene.retryOnTransient);
        expect(portrait.rerunsWithoutRepaying).toBe(scene.rerunsWithoutRepaying);
    });
});

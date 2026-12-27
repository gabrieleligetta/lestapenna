import { DEFAULT_SHOT, FRAMINGS_BY_KIND, shotLines } from '../../../src/bard/imageShot';

/**
 * How the picture is taken, as opposed to what is in it.
 *
 * Nothing imported this file before: its defaults were asserted only through
 * whole prompts, which is how «today's behaviour, made explicit» could have
 * stopped being today's behaviour without a test noticing.
 */
describe('shot controls', () => {
    it('states the defaults a person gets when nobody chooses', () => {
        expect(DEFAULT_SHOT.person).toEqual({ framing: 'bust', light: 'soft', background: 'neutral' });
        expect(shotLines('person', null)).toEqual([
            'Framing: head and shoulders.',
            'Lighting: soft and diffuse, gentle shadows.',
            'Background: plain and neutral, nothing competing with the subject.',
        ]);
    });

    it('ignores a framing the subject cannot hold', () => {
        // A tavern has no bust, so the place default answers instead.
        expect(shotLines('place', { framing: 'bust' }))
            .toContain('Framing: a wide shot that takes in the whole place.');
    });

    it('gives a pose only to somebody who can hold one', () => {
        expect(shotLines('person', { pose: 'seated' }).join(' ')).toContain('Pose: seated.');
        expect(shotLines('object', { pose: 'seated' }).join(' ')).not.toContain('Pose:');
        expect(shotLines('place', { pose: 'seated' }).join(' ')).not.toContain('Pose:');
    });

    it('says nothing a scene did not ask for', () => {
        expect(shotLines('place', null, {
            onlyExplicitFraming: true,
            onlyExplicitLightAndBackground: true,
        })).toEqual([]);
    });

    describe('the reference sheet', () => {
        it('is offered for every kind of subject', () => {
            for (const kind of ['person', 'place', 'object'] as const) {
                expect(FRAMINGS_BY_KIND[kind]).toContain('sheet');
            }
        });

        it('asks a person for three whole views on one flat ground', () => {
            const sheet = shotLines('person', { framing: 'sheet' }).join(' ');
            expect(sheet).toContain('three times');
            expect(sheet).toContain('from behind');
            expect(sheet).toContain('nothing cropped');
        });

        it('asks a place for studies rather than a view, which is not a frame to copy', () => {
            // The failure this avoids is measured: handed a place's own photo,
            // the model reproduced its staircase and terraces one for one and
            // reduced the figures to wrong little shapes.
            const sheet = shotLines('place', { framing: 'sheet' }).join(' ');
            expect(sheet).toContain('studies');
            expect(sheet).toContain('not one scene');
            expect(sheet).not.toContain('wide shot');
        });

        it('carries its own light and ground, so no other control can argue with them', () => {
            const lines = shotLines('person', {
                framing: 'sheet',
                pose: 'seated',
                light: 'candlelight',
                background: 'dark',
            });
            expect(lines).toHaveLength(1);
            expect(lines[0]).toContain('character reference sheet');
        });
    });
});

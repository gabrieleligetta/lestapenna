/**
 * What a rescued fragment is called on the archive.
 *
 * The rule decides two things that have to agree or the audio becomes
 * unreachable: the key the object is written under, and the `filename` the
 * database row carries — the transcript page asks for the audio by that name.
 */

import { archivedName, needsTranscode } from '../../../src/scripts/archive-local-fragments';

describe('naming a fragment on its way to the archive', () => {
    it('turns a decoded FLAC into the Opus it should have been', () => {
        expect(needsTranscode('123-456.flac')).toBe(true);
        expect(archivedName('123-456.flac')).toBe('123-456.ogg');
    });

    it('leaves alone what already holds Discord\'s own packets', () => {
        // `RECORDING_CAPTURE_MODE=opus` writes those verbatim: re-encoding them
        // would be a second lossy generation bought for nothing.
        expect(needsTranscode('123-456.ogg')).toBe(false);
        expect(archivedName('123-456.ogg')).toBe('123-456.ogg');
    });

    it('keeps a name that contains dots intact', () => {
        expect(archivedName('100000000000000002-1788290302062.flac'))
            .toBe('100000000000000002-1788290302062.ogg');
    });
});

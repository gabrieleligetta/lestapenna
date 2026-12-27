import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { AudioPlayer } from './AudioPlayer';

const LABELS = { play: 'Play', pause: 'Pause', position: 'Position' };

describe('AudioPlayer', () => {
    it('measures a clip by its own window, in hours once there are hours', () => {
        // A session mix runs for hours; a transcript line runs for seconds, and
        // both use this player, so the clock has to grow a field and lose it.
        const { rerender } = render(
            <AudioPlayer src="/audio" labels={LABELS} clip={{ start: 0, end: 8_564 }} />,
        );
        expect(screen.getByText('0:00 / 2:22:44')).toBeInTheDocument();
        expect(screen.getByRole('slider', { name: 'Position' })).toHaveAttribute('max', '8564');

        rerender(<AudioPlayer src="/audio" labels={LABELS} clip={{ start: 120, end: 125 }} />);
        expect(screen.getByText('0:00 / 0:05')).toBeInTheDocument();
        // The bar spans the line, not the recording the line was cut from.
        expect(screen.getByRole('slider', { name: 'Position' })).toHaveAttribute('max', '5');
    });

    it('stays in place but inert when there is nothing to play', () => {
        render(<AudioPlayer src={undefined} labels={LABELS} ariaLabel="Listen to audio" />);

        expect(screen.getByLabelText('Listen to audio')).not.toHaveAttribute('src');
        expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
        expect(screen.getByRole('slider', { name: 'Position' })).toBeDisabled();
    });
});

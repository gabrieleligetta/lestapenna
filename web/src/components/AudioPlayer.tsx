import { useRef, useState } from 'react';
import { clock } from '../clock';
import './AudioPlayer.css';

/** m:ss, and h:mm:ss once there are hours to show — an hours field on a
 *  two-second transcript line would be noise. */
export interface AudioPlayerLabels {
    play: string;
    pause: string;
    position: string;
}

/**
 * Play, a bar and a clock: the browser's own controls minus the chrome that
 * fights with the page around them — a grey plastic widget in the middle of a
 * paper diary, and one that cannot be told to show a window.
 *
 * `clip` is that window. With one, the bar spans those seconds and nothing
 * else and the time reads from its own start: `#t=start,end` makes the native
 * controls *play* the right seconds, but their bar keeps measuring the whole
 * recording, so a two-second line looks like a dot inside three minutes.
 * Without one the whole file plays and the bar spans its duration.
 */
export function AudioPlayer({
    src,
    labels,
    clip = null,
    preload = 'none',
    startPlaying = false,
    onError,
    ariaLabel,
    ariaDescribedBy,
}: {
    /** Undefined when there is nothing to play yet: the controls stay in place
     *  so the reason can sit beside them, but they do nothing. */
    src: string | undefined;
    labels: AudioPlayerLabels;
    clip?: { start: number; end: number } | null;
    preload?: 'none' | 'metadata';
    /**
     * Play as soon as this source is ready, without a second click.
     *
     * For a player that replaced a failed one: the reader already asked to hear
     * this line, and the substitution is not something they did. Without it the
     * button appears to do nothing — the first click fails, the source is swapped,
     * and the new element sits waiting for a click nobody knows to give.
     */
    startPlaying?: boolean;
    onError?: (playWasRequested: boolean) => void;
    ariaLabel?: string;
    ariaDescribedBy?: string;
}) {
    const audioRef = useRef<HTMLAudioElement>(null);
    const playRequestedRef = useRef(startPlaying);
    const [playing, setPlaying] = useState(false);
    const [position, setPosition] = useState(0);
    const [duration, setDuration] = useState(0);

    const start = clip?.start ?? 0;
    const span = clip ? clip.end - clip.start : duration;

    const requestPlay = (audio: HTMLAudioElement) => {
        playRequestedRef.current = true;
        // A missing/unsupported source rejects this promise as well as emitting
        // the media error handled below. The error callback owns the fallback;
        // leaving the promise unobserved only adds a misleading console error.
        void audio.play().catch(() => undefined);
    };

    const seekTo = (within: number) => {
        const audio = audioRef.current;
        if (!audio) return;
        const clamped = Math.min(Math.max(within, 0), span);
        audio.currentTime = start + clamped;
        setPosition(clamped);
    };

    const toggle = () => {
        const audio = audioRef.current;
        if (!audio) return;
        if (playing) {
            playRequestedRef.current = false;
            audio.pause();
            return;
        }
        // A second click on something that already finished means "again", not
        // "resume", which would only play the silence at the end.
        if (audio.currentTime < start || (span > 0 && audio.currentTime >= start + span - 0.05)) {
            audio.currentTime = start;
        }
        requestPlay(audio);
    };

    return (
        <div className="audio-player">
            <audio
                ref={audioRef}
                preload={preload}
                src={src && clip ? `${src}#t=${clip.start},${clip.end}` : src}
                aria-label={ariaLabel}
                aria-describedby={ariaDescribedBy}
                onError={() => onError?.(playRequestedRef.current)}
                onPlay={() => setPlaying(true)}
                onPause={() => setPlaying(false)}
                onLoadedMetadata={(event) => {
                    if (clip) {
                        seekTo(0);
                        if (startPlaying) requestPlay(event.currentTarget);
                        return;
                    }
                    const total = event.currentTarget.duration;
                    setDuration(Number.isFinite(total) ? total : 0);
                    if (startPlaying) requestPlay(event.currentTarget);
                }}
                onTimeUpdate={(event) => {
                    const audio = event.currentTarget;
                    // The end of a clip is the end of the clip: stop there
                    // rather than running on into whoever spoke next.
                    if (clip && audio.currentTime >= clip.end) {
                        playRequestedRef.current = false;
                        audio.pause();
                        audio.currentTime = start;
                        setPosition(span);
                        return;
                    }
                    setPosition(Math.max(0, audio.currentTime - start));
                }}
            />
            <button
                type="button"
                className="audio-player__button"
                onClick={toggle}
                disabled={!src}
                aria-label={playing ? labels.pause : labels.play}
            >
                {playing ? '❚❚' : '▶'}
            </button>
            <input
                type="range"
                className="audio-player__bar"
                min={0}
                max={span}
                step={0.01}
                value={position}
                disabled={!src}
                aria-label={labels.position}
                onChange={(event) => seekTo(Number(event.target.value))}
            />
            <span className="audio-player__time">
                {clock(position)} / {clock(span)}
            </span>
        </div>
    );
}

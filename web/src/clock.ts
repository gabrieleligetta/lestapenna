/**
 * Elapsed time as a reader expects it: `m:ss`, or `h:mm:ss` once there is an hour.
 *
 * Written twice, in `AudioPlayer` (seconds) and `SessionTranscriptPage`
 * (milliseconds), with the same padding and the same drop-the-hour rule. The
 * unit was the only difference, so it is the caller's to convert.
 */
export function clock(seconds: number): string {
    const whole = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
    const hours = Math.floor(whole / 3600);
    const minutes = Math.floor(whole / 60) % 60;
    const rest = String(whole % 60).padStart(2, '0');
    if (hours === 0) return `${minutes}:${rest}`;
    return `${hours}:${String(minutes).padStart(2, '0')}:${rest}`;
}

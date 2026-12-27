/**
 * Taking one person's lines out of an archived transcript.
 *
 * The file on the bucket is the only complete copy of a session's raw words — the database
 * column is cleared once it is there — so it cannot be deleted because one speaker asked to be
 * forgotten: everybody else's words are in it. It is edited instead.
 */
export interface SpeakerTraces {
    speaker: { names: string[]; timestamps: number[] };
    others: { names: string[]; timestamps: number[] };
}

/** `--- Name (File: 21:04:33) ---`, as `transcript.ts#generateFormattedOutput` writes it. */
const HEADER = /^--- (.*) \(File: (.*)\) ---$/;

/**
 * Minutes and seconds of the fragment's start. Without the hour, because the label was written
 * in the server's time zone of that day and this may run in another.
 */
function clock(timestamp: number): string {
    return new Date(timestamp).toISOString().slice(14, 19);
}

/**
 * A block is this person's when it carries a name only they had, or starts when only they did.
 * The second test covers a sheet renamed since the file was written, and two players who
 * answered to the same name.
 */
export function withoutSpeaker(text: string, { speaker, others }: SpeakerTraces): string {
    const otherNames = new Set(others.names);
    const names = new Set(speaker.names.filter(name => !otherNames.has(name)));
    const otherClocks = new Set(others.timestamps.map(clock));
    const clocks = new Set(speaker.timestamps.map(clock).filter(at => !otherClocks.has(at)));

    let isTheirs = false;
    return text.split('\n').filter(line => {
        const header = HEADER.exec(line);
        if (header) isTheirs = names.has(header[1]) || clocks.has(header[2].slice(-5));
        return !isTheirs;
    }).join('\n');
}

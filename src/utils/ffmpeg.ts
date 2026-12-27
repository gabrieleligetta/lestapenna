import { spawn } from 'child_process';

export interface RunFfmpegOptions {
    /** Label for the error messages (e.g. 'Mixer stem', 'PCM→WAV'). */
    label?: string;
    /** Past this limit the process is killed with SIGKILL and the promise rejected. */
    timeoutMs?: number;
}

/**
 * Runs ffmpeg to completion and resolves only on exit code 0, with the process's stderr.
 * On failure it rejects including the tail of stderr (essential for
 * diagnosing wrong filters/codecs without re-running by hand).
 *
 * The resolved value matters for the analysis filters: `volumedetect` and `silencedetect` report
 * their measurements on stderr of a perfectly successful run, so a caller that only learns about
 * stderr when ffmpeg fails cannot read them at all.
 *
 * Do NOT use for persistent streaming ffmpeg processes (see recorder.ts):
 * this helper only covers run-to-completion conversions.
 */
/**
 * Same contract as `runFfmpeg`, but resolves with what ffmpeg wrote to stdout.
 *
 * For the analyses that need the samples themselves rather than a filter's verdict — decoding a
 * fragment to raw PCM to look for a human pitch in it. Kept here so every run-to-completion ffmpeg
 * call still goes through this one module.
 */
export function runFfmpegBytes(args: string[], opts: RunFfmpegOptions = {}): Promise<Buffer> {
    const label = opts.label || 'ffmpeg';
    return new Promise((resolve, reject) => {
        const proc = spawn('ffmpeg', args);
        const chunks: Buffer[] = [];
        let stderr = '';
        let settled = false;
        proc.stdout.on('data', d => { chunks.push(d as Buffer); });
        proc.stderr.on('data', d => { stderr += d.toString(); });

        const timeout = opts.timeoutMs
            ? setTimeout(() => {
                if (settled) return;
                settled = true;
                try { proc.kill('SIGKILL'); } catch { }
                reject(new Error(`[${label}] ffmpeg timed out dopo ${opts.timeoutMs! / 1000}s`));
            }, opts.timeoutMs)
            : null;

        proc.on('close', (code) => {
            if (settled) return;
            settled = true;
            if (timeout) clearTimeout(timeout);
            if (code === 0) resolve(Buffer.concat(chunks));
            else reject(new Error(`[${label}] ffmpeg uscito con codice ${code}:\n${stderr.slice(-1000)}`));
        });
        proc.on('error', (err) => {
            if (settled) return;
            settled = true;
            if (timeout) clearTimeout(timeout);
            reject(err);
        });
    });
}

export function runFfmpeg(args: string[], opts: RunFfmpegOptions = {}): Promise<string> {
    const label = opts.label || 'ffmpeg';
    return new Promise((resolve, reject) => {
        const proc = spawn('ffmpeg', args);
        let stderr = '';
        let settled = false;
        proc.stderr.on('data', d => { stderr += d.toString(); });

        const timeout = opts.timeoutMs
            ? setTimeout(() => {
                if (settled) return;
                settled = true;
                try { proc.kill('SIGKILL'); } catch { }
                reject(new Error(`[${label}] ffmpeg timed out dopo ${opts.timeoutMs! / 1000}s`));
            }, opts.timeoutMs)
            : null;

        proc.on('close', (code) => {
            if (settled) return;
            settled = true;
            if (timeout) clearTimeout(timeout);
            if (code === 0) resolve(stderr);
            else reject(new Error(`[${label}] ffmpeg uscito con codice ${code}:\n${stderr.slice(-1000)}`));
        });
        proc.on('error', (err) => {
            if (settled) return;
            settled = true;
            if (timeout) clearTimeout(timeout);
            reject(err);
        });
    });
}

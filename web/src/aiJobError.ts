import type { AiJob } from './api/types';
import type { Messages } from './i18n/messages';

/**
 * What to tell someone whose queued job failed.
 *
 * `error_kind` is the classification the backend already stores; `error_message`
 * is the raw text that produced it — a provider's sentence, an internal error,
 * sometimes neither in the viewer's language nor in anybody's. It used to be
 * shown as it came, so an Italian instance told a German table «Nessuna chiave
 * configurata» in the middle of a German page.
 *
 * So the kind decides the wording, and the raw message survives only where
 * nothing else can be said: `internal`, or a row whose kind predates this.
 */
export function jobErrorMessage(job: AiJob | undefined, t: Messages): string {
    switch (job?.error_kind) {
        case 'interrupted': return t.aiJobs.interrupted;
        case 'refused': return t.aiJobs.errorRefused;
        case 'reference': return t.aiJobs.errorReference;
        case 'not_configured': return t.aiJobs.errorNotConfigured;
        case 'provider': return t.aiJobs.errorProvider;
        case 'storage': return t.aiJobs.errorStorage;
        default: return job?.error_message || t.aiJobs.failed;
    }
}

import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { SessionProcessingStatus } from './SessionProcessingStatus';
import { renderWithProviders } from '../test/renderWithProviders';
import type { SessionProcessingStatus as Data } from '../api/types';

function data(overrides: Partial<Data> = {}): Data {
    return {
        phase: 'TRANSCRIBING',
        stoppedReason: null,
        automaticResume: null,
        recordingCounts: {},
        batch: null,
        ...overrides,
    };
}

function render(body: Data, locale: 'en' | 'it' = 'en') {
    renderWithProviders(
        <SessionProcessingStatus campaignId="1" sessionId="s1" data={body} />,
        { route: '/campaigns/1/sessions/s1', path: '/campaigns/:campaignId/sessions/:sessionId', locale },
    );
}

/**
 * This is the one screen a table sees when its chronicle has not arrived, and
 * it used to print the worker's own vocabulary at them — «Secured: 3 ·
 * Transcribed: 5», untranslated in every language, because the label helper
 * only lowercases a constant.
 */
describe('a session that has not been published yet', () => {
    it('names the Gemini daily limit and automatic restart time', () => {
        render(data({ automaticResume: {
            resource: 'gemini', reason: 'daily_limit', resumesAt: Date.now() + 86_400_000,
        } }), 'it');
        expect(screen.getByRole('heading', { name: 'Sessione in pausa' })).toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent(/Gemini.*quota giornaliera.*tentativo automatico/i);
        expect(screen.queryByRole('button', { name: /riprendi|retry/i })).not.toBeInTheDocument();
    });

    it('names the storage cap without asking for a manual retry', () => {
        render(data({ automaticResume: {
            resource: 'storage', reason: 'daily_limit', resumesAt: Date.now() + 86_400_000,
        } }), 'it');
        expect(screen.getByRole('status')).toHaveTextContent(/bucket.*limite giornaliero.*tentativo automatico/i);
    });

    it('counts what is finished rather than naming pipeline states', () => {
        render(data({
            recordingCounts: {
                PROCESSED: 10, SKIPPED: 2, SECURED: 3, TRANSCRIBED: 2, ERROR: 1,
            },
        }));

        // Four numbers that add up to the evening, each meaning one thing.
        // «Done» used to fold the silences in with the transcripts, and the
        // sum was read — twice, by the person who built this — as «the
        // provider only managed that many».
        expect(screen.getByText('10 transcribed')).toBeInTheDocument();
        expect(screen.getByText('5 under way')).toBeInTheDocument();
        expect(screen.getByText('2 silences')).toBeInTheDocument();
        expect(screen.getByText('1 to fix')).toBeInTheDocument();

        // Case-sensitive on purpose: «transcribed» is now an ordinary word in
        // the copy, while SECURED and TRANSCRIBED are the worker's own state
        // names — and those are what must never reach the page.
        expect(screen.queryByText(/SECURED|TRANSCRIBED/)).not.toBeInTheDocument();
    });

    it('says what it is doing, not which phase constant it is in', () => {
        render(data({ phase: 'SUMMARIZING' }));
        expect(screen.getByText(/writing the chronicle/i)).toBeInTheDocument();
        expect(screen.queryByText(/summarizing/i)).not.toBeInTheDocument();
    });

    it('distinguishes a stop waiting on the table from a crash', () => {
        render(data({ phase: 'ERROR', stoppedReason: 'blocked_gave_up' }));
        expect(screen.getByText(/was not working.*not fixed in time/i)).toBeInTheDocument();
    });

    it('offers the retry only when something actually failed', () => {
        render(data({ recordingCounts: { PROCESSED: 4 } }));
        expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();

        screen.getByText('4 transcribed');
    });
});

/**
 * The shape the worst night of this pipeline actually left behind: one fragment
 * no engine could read stopped the run, and everything else stayed QUEUED behind
 * a Gemini batch that had already finished. Nothing is in ERROR, the batch did
 * not fail, and for a while that combination offered the table no way forward.
 */
describe('a session stopped with nothing of its own in error', () => {
    const stuck = data({
        phase: 'ERROR',
        stoppedReason: 'failed',
        recordingCounts: { QUEUED: 496, SKIPPED: 117 },
        batch: {
            state: 'JOB_STATE_SUCCEEDED', jobName: 'batches/abc',
            submittedAt: 1, model: 'gemini-3.8-flash', fileCount: 496,
        },
    });

    it('says nothing is lost and what the two moves are', () => {
        render(stuck);
        expect(screen.getByText(/Nothing was lost.*Press Resume/i)).toBeInTheDocument();
    });

    it('names the holes to fix first when there are any', () => {
        render(data({
            phase: 'ERROR',
            stoppedReason: 'failed',
            recordingCounts: { PROCESSED: 495, ERROR: 1 },
            batch: null,
        }));
        expect(screen.getByText(/One piece of the recording could not be turned into text/i))
            .toBeInTheDocument();
    });

    /**
     * Resuming with a hole open would write the chronicle without it, and the
     * chronicle is written once. The way out of the wait is the transcript page:
     * type the words, or throw the fragment away.
     */
    it('withholds the resume button while a fragment still waits for a person', () => {
        render(data({
            phase: 'ERROR',
            stoppedReason: 'failed',
            recordingCounts: { PROCESSED: 495, ERROR: 1 },
            batch: null,
        }));

        expect(screen.queryByRole('button', { name: /retry|try again/i })).not.toBeInTheDocument();
        // But the way to fix it is right there.
        expect(screen.getByRole('link', { name: /transcript/i })).toBeInTheDocument();
    });

    it('still offers to pick the evening up again', () => {
        render(stuck);
        expect(screen.getByRole('button', { name: /retry|try again/i })).toBeInTheDocument();
    });

    it('points at the words, so the holes can be read and typed out', () => {
        render(stuck);
        expect(screen.getByRole('link', { name: /transcript/i }))
            .toHaveAttribute('href', expect.stringContaining('/sessions/s1/transcript'));
    });
});

import { useCallback, useState } from 'react';
import { apiFetch } from './client';

/**
 * The write half the action hooks share: busy while a request is out, the error message
 * when it fails, and the caller's invalidation once it succeeds — awaited, so whoever
 * reads the cache right after the call sees the new data.
 *
 * `useStorageActions` keeps its own copy on purpose: it holds the whole failure, code and
 * values, because the storage form words those refusals in the reader's language.
 */
export function useApiRunner(invalidate: () => Promise<unknown>) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const run = useCallback(async <T,>(path: string, method: string, body?: unknown): Promise<T | null> => {
        setBusy(true);
        setError(null);
        try {
            const result = await apiFetch<T>(path, {
                method,
                ...(body === undefined ? {} : {
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body),
                }),
            });
            await invalidate();
            return result;
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : 'Request failed');
            return null;
        } finally {
            setBusy(false);
        }
    }, [invalidate]);

    return { busy, error, setError, run };
}

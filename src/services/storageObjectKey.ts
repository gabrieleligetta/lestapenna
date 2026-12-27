import path from 'path';

/**
 * The traversal guard for every object key this process accepts.
 *
 * It lived twice — once in `entityMediaStorage.ts`, once in `reportsStorage.ts` —
 * with the same regex and the same two extra checks copied across. A trust
 * boundary is the last thing that should exist in two places: tightening one
 * copy silently leaves the other open.
 */
const OBJECT_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9/_.-]*$/;

/** `store` names the caller, so the error still says which store refused the key. */
export function assertObjectKey(key: string, store: string): void {
    if (!OBJECT_KEY_RE.test(key) || key.includes('..') || key.startsWith('/')) {
        throw new Error(`Invalid ${store} object key`);
    }
}

/** The key resolved under `localDirectory`, or a throw if it resolves outside it. */
export function localObjectPath(key: string, localDirectory: string, store: string): string {
    assertObjectKey(key, store);
    const root = path.resolve(localDirectory);
    const target = path.resolve(root, key);
    if (!target.startsWith(`${root}${path.sep}`)) {
        // Capitalised to keep the message byte-identical to the two it replaces:
        // it is what an operator greps for in the logs.
        throw new Error(`${store[0].toUpperCase()}${store.slice(1)} path escapes local storage root`);
    }
    return target;
}

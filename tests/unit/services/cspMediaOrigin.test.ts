/**
 * Pictures and audio come from this origin, and the policy has to keep it that way.
 *
 * This file used to assert the opposite: that every provider in the storage
 * registry was named in `img-src`/`media-src`, because the API redirected the
 * browser to a signed URL on the table's own bucket. The list could never be
 * complete — the first table to bring a self-hosted store put its bucket on a
 * private network, where the signed URL was valid and the address was reachable
 * by the server and by nobody else. The page reported the recording as gone.
 *
 * So the bytes come through the API now, and this checks the consequence: a
 * remote host reappearing in either directive means a redirect came back, and
 * with it a page that works only for whoever can reach that bucket.
 */

import * as fs from 'fs';
import * as path from 'path';

const caddyfile = fs.readFileSync(
    path.join(__dirname, '..', '..', '..', 'Caddyfile'),
    'utf8',
);

/** The one CSP line, so a match cannot come from a comment above it. */
const policy = caddyfile
    .split('\n')
    .find(line => line.includes('Content-Security-Policy')) ?? '';

function directive(name: string): string {
    const found = /(?:^|;)\s*([a-z-]+)([^;"]*)/g;
    for (const [, key, value] of policy.matchAll(found)) {
        if (key === name) return value.trim();
    }
    return '';
}

describe('the media origins the browser is allowed', () => {
    it('has a policy to check at all', () => {
        expect(directive('img-src')).not.toBe('');
        expect(directive('media-src')).not.toBe('');
    });

    it('serves pictures and audio from this origin only', () => {
        // `data:`/`blob:` are the report dialog's own preview, made from bytes the
        // page already holds — not a store.
        expect(directive('img-src').split(/\s+/).sort()).toEqual(["'self'", 'blob:', 'data:']);
        expect(directive('media-src')).toBe("'self'");
    });

    it('names no storage host, and no placeholder for one', () => {
        expect(policy).not.toMatch(/objectstorage|backblaze|cloudflarestorage|scw\.cloud|amazonaws/);
        expect(policy).not.toContain('CSP_EXTRA_MEDIA_HOSTS');
    });
});

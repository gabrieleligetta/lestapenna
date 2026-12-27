/**
 * A signed bucket URL is never handed to a person.
 *
 * It is the right tool between machines — the companion PC fetches its audio
 * with one, the mixer moves files with one — and the wrong one for a link in a
 * Discord message or an e-mail. Two reasons, both paid for. It opens for whoever
 * the message is forwarded to, table or not, for as long as it lasts. And under
 * BYOB the bucket is whatever the table brought: the first self-hosted one sat
 * on a private network, so the link was valid, the address was reachable by the
 * server and by nobody else, and the recording looked lost.
 *
 * What people get instead is the session's own page, behind the same login as
 * everything else, streaming through the API. This checks that the modules that
 * write to people do not go back to signing.
 */

import * as fs from 'fs';
import * as path from 'path';

const root = path.join(__dirname, '..', '..', '..', 'src');

/** Every .ts file under the given source directories. */
function sourcesUnder(...dirs: string[]): string[] {
    const found: string[] = [];
    const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.name.endsWith('.ts')) found.push(full);
        }
    };
    for (const dir of dirs) walk(path.join(root, dir));
    return found;
}

describe('what the bot sends to people', () => {
    it('never signs a bucket URL in a Discord message or an e-mail', () => {
        const offenders = sourcesUnder('commands', 'reporter')
            .filter(file => fs.readFileSync(file, 'utf8').includes('getPresignedUrl'))
            .map(file => path.relative(root, file));

        expect(offenders).toEqual([]);
    });

    it('still signs where the reader is a machine', () => {
        // Not a style rule: the worker hands the URL to the table's own PC, which
        // is not a browser and is not on the far side of a login.
        const scriba = fs.readFileSync(path.join(root, 'workers', 'scriba.ts'), 'utf8');
        expect(scriba).toContain('getPresignedUrl');
    });
});

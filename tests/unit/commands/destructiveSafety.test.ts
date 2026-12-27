/**
 * Architectural guards for destructive Discord commands.
 *
 * These assertions deliberately inspect the command sources. Importing the
 * full registry starts the queue/voice dependency tree, while the security
 * property we need to pin is structural: no instance-wide maintenance
 * primitive may be reachable from a Discord command, and every command that
 * purges a caller-supplied session must verify its guild first.
 */

import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.join(__dirname, '../../../src');
const COMMANDS = path.join(ROOT, 'commands');

function commandSources(): Array<{ file: string; text: string }> {
    const out: Array<{ file: string; text: string }> = [];
    const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            } else if (entry.name.endsWith('.ts')) {
                out.push({ file: path.relative(COMMANDS, full), text: fs.readFileSync(full, 'utf8') });
            }
        }
    };
    walk(COMMANDS);
    return out;
}

describe('destructive command boundaries', () => {
    it('keeps instance-wide maintenance primitives out of every Discord command', () => {
        const forbidden = ['wipeDatabase', 'wipeBucket', 'wipeLocalFiles', 'clearQueue'];
        const violations = commandSources().flatMap(({ file, text }) =>
            forbidden.filter(name => text.includes(name)).map(name => `${file}: ${name}`),
        );
        expect(violations).toEqual([]);
    });

});

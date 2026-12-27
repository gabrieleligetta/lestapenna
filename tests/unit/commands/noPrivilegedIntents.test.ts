/**
 * The guard for the reason the commands became slash commands.
 *
 * `MessageContent` is a privileged intent. Above a hundred servers Discord
 * grants it case by case, and only when nothing else would do — which is not
 * true of a bot whose commands can all be slash commands. Reading the source
 * rather than the running client is deliberate: importing the bootstrap starts
 * the queue, the database and the voice stack, and what has to be pinned here
 * is a declaration, not a behaviour.
 */

import * as fs from 'fs';
import * as path from 'path';

const ENTRY = path.join(__dirname, '../../../src/index.ts');

describe('gateway intents', () => {
    const source = fs.readFileSync(ENTRY, 'utf8');
    const declaration = source.slice(source.indexOf('new Client('), source.indexOf('});', source.indexOf('new Client(')));

    it('asks for no privileged intent', () => {
        expect(declaration).not.toContain('MessageContent');
        expect(declaration).not.toContain('GuildMembers');
        expect(declaration).not.toContain('GuildPresences');
    });

    it('does not ask to receive messages at all', () => {
        // Publishing a recap into a channel needs no intent. Only receiving
        // does, and nothing receives any more.
        expect(declaration).not.toContain('GuildMessages');
        expect(source).not.toContain("client.on('messageCreate'");
    });

    it('still asks for what the recorder needs', () => {
        expect(declaration).toContain('GatewayIntentBits.Guilds');
        expect(declaration).toContain('GatewayIntentBits.GuildVoiceStates');
    });
});

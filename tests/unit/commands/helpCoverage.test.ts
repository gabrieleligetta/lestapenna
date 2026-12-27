/**
 * The guard that stops the help from drifting again.
 *
 * The previous help was a hand-written list, so every command added after it was
 * written simply never appeared, and two commands it did name had been deleted
 * long before. Nothing failed, because nothing checked. This is the check: a
 * command without `category` and `descriptionKey` cannot be browsed, so it is a
 * test failure rather than a command nobody can find.
 *
 * It reads the sources rather than importing them. Importing registry.ts pulls
 * in the entire command tree — and with it BullMQ, Redis and the Discord voice
 * stack — which hangs the run; mocking all of that would be a large, brittle
 * fixture that tests the mocks more than the commands. What matters here is what
 * the files *declare*, and that is exactly what is read.
 */

import * as fs from 'fs';
import * as path from 'path';
import { en } from '../../../src/i18n/locales/en';
import { it as itLocale } from '../../../src/i18n/locales/it';
import { es } from '../../../src/i18n/locales/es';
import { fr } from '../../../src/i18n/locales/fr';
import { de } from '../../../src/i18n/locales/de';
import { ptBR } from '../../../src/i18n/locales/pt-BR';
import { CATEGORY_ORDER } from '../../../src/commands/types';
import {
    DISCORD_NAME_PATTERN,
    LOCALIZED_COMMAND_NAMES,
    localizeCommandNames,
} from '../../../src/commands/localizedNames';

const COMMANDS_DIR = path.join(__dirname, '../../../src/commands');
const LOCALES: Record<string, Record<string, string>> = {
    en, it: itLocale, es, fr, de, 'pt-BR': ptBR,
};

interface Declared {
    export: string;
    file: string;
    name: string;
    aliases: string[];
    slashAliases: string[];
    adminOnly: boolean;
    operatorOnly: boolean;
    category?: string;
    descriptionKey?: string;
}

/**
 * The export names registry.ts actually registers.
 *
 * Two of them are imported renamed (`listCommand as listSessionsCommand`), so
 * the local identifier passed to register() is not the exported name: the
 * aliases are resolved back before matching.
 */
function registeredExports(): Set<string> {
    const src = fs.readFileSync(path.join(COMMANDS_DIR, 'registry.ts'), 'utf8');

    const localToExported = new Map<string, string>();
    for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from/g)) {
        for (const piece of m[1].split(',')) {
            const renamed = piece.trim().match(/^(\w+)\s+as\s+(\w+)$/);
            if (renamed) localToExported.set(renamed[2], renamed[1]);
        }
    }

    return new Set(
        [...src.matchAll(/dispatcher\.register\((\w+)\)/g)]
            .map(m => localToExported.get(m[1]) ?? m[1]),
    );
}

/** Every `export const xCommand: Command = { … }` under src/commands. */
function declaredCommands(): Declared[] {
    const out: Declared[] = [];
    const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) { walk(full); continue; }
            if (!entry.name.endsWith('.ts')) continue;

            const src = fs.readFileSync(full, 'utf8');
            for (const m of src.matchAll(/export const (\w+Command)\s*:\s*Command\s*=\s*\{/g)) {
                // To the next command in the file, not a fixed window: a
                // 600-character slice stopped before `operatorOnly` on any
                // command carrying a long comment, so the flag read as absent
                // and a test asserting on it passed while blind.
                const from = m.index! + m[0].length;
                const next = src.indexOf('export const', from);
                const body = src.slice(from, next === -1 ? src.length : next);
                const name = body.match(/name:\s*'([^']+)'/);
                const aliases = body.match(/aliases:\s*\[([^\]]*)\]/);
                const slashAliases = body.match(/slashAliases:\s*\[([^\]]*)\]/);
                const category = body.match(/category:\s*'([^']+)'/);
                const descriptionKey = body.match(/descriptionKey:\s*'([^']+)'/);
                if (!name) continue;
                out.push({
                    export: m[1],
                    file: path.relative(COMMANDS_DIR, full),
                    name: name[1],
                    aliases: aliases
                        ? aliases[1].split(',').map(s => s.trim().replace(/'/g, '')).filter(Boolean)
                        : [],
                    slashAliases: slashAliases
                        ? slashAliases[1].split(',').map(s => s.trim().replace(/'/g, '')).filter(Boolean)
                        : [],
                    adminOnly: /adminOnly:\s*true/.test(body),
                    operatorOnly: /operatorOnly:\s*true/.test(body),
                    category: category?.[1],
                    descriptionKey: descriptionKey?.[1],
                });
            }
        }
    };
    walk(COMMANDS_DIR);
    return out;
}

const registered = registeredExports();
const all = declaredCommands();
const commands = all.filter(c => registered.has(c.export));

describe('command metadata', () => {
    it('finds a plausible number of registered commands', () => {
        // A floor: if the parsing above silently matched nothing, every other
        // assertion here would pass vacuously. It is well under the real count
        // on purpose — the bot is shrinking to session and configuration, and a
        // floor that tracks the census would have to be edited by whoever
        // removes a command, which is exactly when nobody rechecks it.
        expect(commands.length).toBeGreaterThan(10);
    });

    it('does not leave a command declared but never registered', () => {
        // mergeItemCommand and mergeQuestCommand lived like this for months:
        // written, exported, dead.
        const orphans = all.filter(c => !registered.has(c.export)).map(c => `${c.export} (${c.file})`);
        expect(orphans).toEqual([]);
    });

    it('does not expose an instance-wide wipe command through Discord', () => {
        const names = commands.flatMap(c => [c.name, ...c.aliases]);
        expect(names).not.toContain('wipe');
        expect(names).not.toContain('softwipe');
    });

    it.each(commands.map(c => [c.name, c] as const))('%s declares a valid category', (_n, cmd) => {
        expect(cmd.category).toBeDefined();
        expect(CATEGORY_ORDER).toContain(cmd.category as never);
    });

    it.each(commands.map(c => [c.name, c] as const))('%s declares a description key', (_n, cmd) => {
        expect(cmd.descriptionKey).toBeDefined();
        expect(Object.keys(en)).toContain(cmd.descriptionKey);
    });

    it('has a non-empty description in all six locales', () => {
        const missing: string[] = [];
        for (const cmd of commands) {
            for (const [locale, dict] of Object.entries(LOCALES)) {
                const text = dict[cmd.descriptionKey!];
                if (!text || !text.trim()) missing.push(`${cmd.name} / ${locale}`);
            }
        }
        expect(missing).toEqual([]);
    });

    /**
     * A published name a client shows in its own language.
     *
     * The aliases that used to do this (`$ascolta`) went with the message
     * content intent: what a table types now is a slash command, and Discord
     * shows one name per locale. Without a translation an Italian table sees
     * `/listen`, which is what was reported.
     */
    const publishedNames = commands.flatMap(cmd => [cmd.name, ...cmd.slashAliases]);

    it('translates every published command name into the other five languages', () => {
        // No exceptions any more. `setcmd`, `setsummary` and `setemail` were the
        // last three, excused as switches rather than words — which described
        // the English names, not what a table reads in the picker.
        const untranslated = publishedNames.filter(name => !LOCALIZED_COMMAND_NAMES[name]);
        expect(untranslated).toEqual([]);
    });

    it('translates nothing that is not published', () => {
        // A name Discord never receives is a translation nobody reads, and a
        // command removed from the bot leaving its names behind is how a table
        // ends up typing something that does not exist.
        const orphans = Object.keys(LOCALIZED_COMMAND_NAMES)
            .filter(name => !publishedNames.includes(name));
        expect(orphans).toEqual([]);
    });

    it('keeps every translated name legal and unique inside its language', () => {
        const illegal: string[] = [];
        const clashes: string[] = [];
        const seen = new Map<string, string>();

        for (const [name, translations] of Object.entries(LOCALIZED_COMMAND_NAMES)) {
            for (const [locale, translated] of Object.entries(translations)) {
                if (!DISCORD_NAME_PATTERN.test(translated) || translated !== translated.toLowerCase()) {
                    illegal.push(`${name} / ${locale}: ${translated}`);
                }
                const key = `${locale}:${translated}`;
                const previous = seen.get(key);
                if (previous) clashes.push(`${key}: ${previous} vs ${name}`);
                seen.set(key, name);
            }
        }

        expect(illegal).toEqual([]);
        expect(clashes).toEqual([]);
    });

    it('does not register the same name twice under different commands', () => {
        // Registration is last-one-wins, so a duplicate silently makes one
        // command unreachable — which is exactly how $autoupdate disappeared,
        // and how $resume came to mean something other than what it says.
        const seen = new Map<string, string>();
        const clashes: string[] = [];
        for (const cmd of commands) {
            for (const token of [cmd.name, ...cmd.aliases]) {
                const previous = seen.get(token);
                if (previous && previous !== cmd.name) {
                    clashes.push(`$${token}: ${previous} vs ${cmd.name}`);
                }
                seen.set(token, cmd.name);
            }
        }
        expect(clashes).toEqual([]);
    });
});

/**
 * The rewrite that keeps the translations honest.
 *
 * Command names are mentioned inline in six locale files, and they had drifted
 * both ways — the Italian file said `/recover`, the English one `/riprendi`.
 * They are resolved at render time now, so this is the check that the rewrite
 * catches a command and leaves a URL alone.
 */
describe('localizeCommandNames', () => {
    it('rewrites a command into the name that locale can type', () => {
        expect(localizeCommandNames('Scrivi /help npc', 'it')).toBe('Scrivi /aiuto npc');
        expect(localizeCommandNames('Usa `/recover`', 'it')).toBe('Usa `/recupera`');
    });

    it('brings a name back to English, whatever the file says', () => {
        expect(localizeCommandNames('Type `/riprendi`', 'en')).toBe('Type `/resume`');
    });

    it('leaves URLs and untranslated commands alone', () => {
        expect(localizeCommandNames('https://lestapenna.quest/help', 'it'))
            .toBe('https://lestapenna.quest/help');
        expect(localizeCommandNames('`/rebuild`', 'it')).toBe('`/rebuild`');
    });
});

/**
 * A command the bot tells the whole channel to run has to be runnable by the
 * whole channel.
 *
 * `publish.mixFailed` and `publish.summaryError` say «use `/recover` to retry»
 * to everyone present, and for a long time `/recover` was operator-only: the
 * table read an instruction, typed it, and was refused. The gate is the thing
 * that was wrong, not the message — nothing in that command spends money or
 * deletes anything, it re-queues work already paid for.
 */
describe('what the bot asks the table to do', () => {
    const byName = new Map<string, Declared>();
    for (const command of commands) {
        byName.set(command.name, command);
        for (const alias of [...command.aliases, ...command.slashAliases]) byName.set(alias, command);
    }

    /**
     * Messages that name a gated command **to the person who holds the gate**.
     *
     * The welcome embed is addressed to whoever just installed the bot, and the
     * email reminder says «Admin:» before the command it names. Both are the
     * exception the rule is worth having: everything else must be runnable by
     * whoever reads it.
     */
    const ADDRESSED_TO_THE_ADMIN = new Set(['welcome.channelsValue', 'session.emailReminder']);

    it('never suggests a command the reader is not allowed to run', () => {
        const suggested = new Set<string>();
        for (const [key, text] of Object.entries(en)) {
            // The help describes every command, including the gated ones: it is
            // a catalogue, not an instruction to the person reading.
            if (key.startsWith('help.') || typeof text !== 'string') continue;
            if (ADDRESSED_TO_THE_ADMIN.has(key)) continue;
            for (const m of text.matchAll(/`\/([a-z0-9_-]+)`/g)) suggested.add(m[1]);
        }

        const unreachable = [...suggested]
            .map(name => byName.get(name))
            .filter((c): c is Declared => Boolean(c) && (c!.adminOnly || c!.operatorOnly))
            .map(c => c.name);

        expect(unreachable).toEqual([]);
    });
});

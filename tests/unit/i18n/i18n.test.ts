import {
    t, normalizeLocale, whisperLanguage, aiOutputDirective, speechContextPrompt,
    SUPPORTED_LOCALES, Locale,
} from '../../../src/i18n';
import { en } from '../../../src/i18n/locales/en';

describe('i18n', () => {
    describe('t()', () => {
        it('translates into the requested language', () => {
            expect(t('it', 'common.errorTitle')).toBe('❌ Errore');
            expect(t('en', 'common.errorTitle')).toBe('❌ Error');
            expect(t('de', 'common.errorTitle')).toBe('❌ Fehler');
        });

        it('interpola i parametri {nome}', () => {
            const msg = t('en', 'dispatcher.adminOnly', { cmd: '$ascolta' });
            expect(msg).toContain('$ascolta');
            expect(msg).not.toContain('{cmd}');
        });

        it('leaves placeholders untouched when no parameter is given', () => {
            expect(t('en', 'common.executionError')).toContain('{cmd}');
        });
    });

    describe('dizionari', () => {
        it('every locale has all of en\'s keys (at runtime, beyond the TS constraint)', () => {
            const keys = Object.keys(en);
            for (const locale of SUPPORTED_LOCALES) {
                for (const key of keys) {
                    const value = t(locale as Locale, key as keyof typeof en);
                    expect(typeof value).toBe('string');
                    expect(value.length).toBeGreaterThan(0);
                }
            }
        });

        it('every translation keeps the placeholders of the English text', () => {
            const placeholders = (value: string) =>
                (value.match(/\{\w+\}/g) ?? []).sort();

            for (const [key, englishValue] of Object.entries(en)) {
                const expected = placeholders(englishValue);
                for (const locale of SUPPORTED_LOCALES) {
                    expect(placeholders(t(locale, key as keyof typeof en))).toEqual(expected);
                }
            }
        });
    });

    describe('normalizeLocale()', () => {
        it('mappa i locale Discord sui supportati', () => {
            expect(normalizeLocale('en-US')).toBe('en');
            expect(normalizeLocale('en-GB')).toBe('en');
            expect(normalizeLocale('es-ES')).toBe('es');
            expect(normalizeLocale('es-419')).toBe('es');
            expect(normalizeLocale('pt-BR')).toBe('pt-BR');
            expect(normalizeLocale('pt')).toBe('pt-BR');
            expect(normalizeLocale('it')).toBe('it');
            expect(normalizeLocale('IT')).toBe('it');
        });

        it('rejects unsupported languages', () => {
            expect(normalizeLocale('ja')).toBeNull();
            expect(normalizeLocale('xx')).toBeNull();
            expect(normalizeLocale('')).toBeNull();
            expect(normalizeLocale(null)).toBeNull();
        });
    });

    describe('whisperLanguage()', () => {
        it('reduces pt-BR to pt, leaving the others untouched', () => {
            expect(whisperLanguage('pt-BR')).toBe('pt');
            expect(whisperLanguage('it')).toBe('it');
            expect(whisperLanguage('en')).toBe('en');
        });
    });

    describe('speechContextPrompt()', () => {
        it('is written in the language being spoken, for every locale', () => {
            // The point of an initial_prompt is to bias the decoder towards the
            // vocabulary of the language in the room. An Italian sentence handed
            // to an English table biases it towards the wrong words — which is
            // what the companion app did for every table, because the sentence
            // was hardcoded in its Whisper sidecar.
            for (const locale of SUPPORTED_LOCALES) {
                expect(speechContextPrompt(locale).length).toBeGreaterThan(0);
            }
            expect(speechContextPrompt('it')).toContain('incantesimi');
            expect(speechContextPrompt('en')).toContain('spells');
            expect(speechContextPrompt('de')).toContain('Zaubersprüche');
            // And no locale gets somebody else's language by accident.
            expect(speechContextPrompt('en')).not.toContain('incantesimi');
        });
    });

    describe('aiOutputDirective()', () => {
        it('nomina la lingua in inglese', () => {
            expect(aiOutputDirective('de')).toContain('German');
            expect(aiOutputDirective('pt-BR')).toContain('Brazilian Portuguese');
        });
    });
});

/**
 * The prompt bodies, not the call sites.
 *
 * `aiOutputDirective` was already wired everywhere and the audit of 2026-08-27
 * checked exactly that — but the tool descriptions, the loop's repair messages
 * and the RAG card scaffolding were still Italian inside those English prompts,
 * because nothing looked at what the prompt actually said. This does.
 */
describe('the instruction language of what the model reads', () => {
    // Short, and each one impossible in an English sentence: a longer list makes
    // the failure message vague, and function words like "e" or "a" false-fire.
    const ITALIAN = /\b(nessun[ao]?|della|delle|questo|questa|trascrizione|sessione|giocatore|personaggio|luogo|missione|elenca|restituisce|cerca|recupera|usa|devi|risposta|entità|entita|prima del|non consentito)\b/i;

    function offenders(strings: Array<[string, string]>): string[] {
        return strings
            .filter(([, text]) => ITALIAN.test(text))
            .map(([where, text]) => `${where}: ${text.slice(0, 80)}`);
    }

    it('every agent tool describes itself in English', () => {
        const { createAgentTools, createBardoTools, createAppearanceTools, createTranscriptReadingTools } =
            require('../../../src/bard/agent/tools');
        const { SessionRagIndex } = require('../../../src/bard/agent/sessionRag');

        const tools = [
            ...createAgentTools(1, new SessionRagIndex(''), ''),
            ...createBardoTools(1),
            ...createAppearanceTools(1),
            ...createTranscriptReadingTools(1),
        ];
        expect(tools.length).toBeGreaterThan(20);

        const strings: Array<[string, string]> = [];
        for (const tool of tools) {
            strings.push([`${tool.name}.description`, tool.description]);
            for (const [param, description] of Object.entries(tool.parameters ?? {})) {
                strings.push([`${tool.name}.${param}`, String(description)]);
            }
        }
        expect(offenders(strings)).toEqual([]);
    });

    it('every steering message the loop sends back is English', () => {
        const steering = require('../../../src/bard/agent/steering');
        const strings: Array<[string, string]> = Object.entries(steering).map(([name, value]) => [
            name,
            typeof value === 'function' ? (value as (arg: any) => string)(['x']) : String(value),
        ]);
        expect(strings.length).toBeGreaterThan(5);
        expect(offenders(strings)).toEqual([]);
    });

    it('the official RAG card headers are English', () => {
        const headers = require('../../../src/bard/rag/cardHeaders');
        const strings: Array<[string, string]> = Object.entries(headers)
            .filter(([, value]) => typeof value === 'function')
            .map(([name, build]) => [name, (build as (...a: string[]) => string)('X', 'Y')]);
        expect(strings.length).toBeGreaterThan(5);
        expect(offenders(strings)).toEqual([]);
        for (const [, header] of strings) expect(header).toMatch(/^\[\[OFFICIAL /);
    });
});

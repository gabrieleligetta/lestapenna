import type { Locale } from '../i18n';

/** The five languages a name is translated into. English is the name itself. */
export type TranslatedName = Record<Exclude<Locale, 'en'>, string>;

/**
 * What each published slash command is called in a client set to that language.
 *
 * Discord shows one name per locale, and it is the only one that locale can
 * type: an Italian table saw `/listen` and nothing else, because the bot sent
 * `description_localizations` and no `name_localizations`. The aliases that used
 * to serve this purpose (`$ascolta`) died with the message-content intent, so
 * this table is what is left of them — and it is a table rather than i18n keys
 * because a command name is an identifier Discord validates, not prose: the six
 * columns have to be read side by side to keep them unique and legal.
 *
 * Rules Discord enforces, and `helpCoverage.test.ts` with it: lowercase,
 * 1–32 characters, only letters (accented included), digits, `-` and `_`, and
 * unique within a locale.
 *
 * Only published names are here, and every published name is here: a command
 * Discord shows in the picker is a command an Italian table has to be able to
 * read. `setcmd`, `setsummary` and `setemail` were the last exceptions — left
 * English because they looked like switches rather than words — and a table
 * that types `/canalecomandi` is not typing a switch.
 */
export const LOCALIZED_COMMAND_NAMES: Record<string, TranslatedName> = {
    // Sessions
    listen: { it: 'ascolta', es: 'escuchar', fr: 'écouter', de: 'zuhören', 'pt-BR': 'escutar' },
    stop: { it: 'termina', es: 'terminar', fr: 'terminer', de: 'beenden', 'pt-BR': 'terminar' },
    pause: { it: 'pausa', es: 'pausa', fr: 'pause', de: 'pause', 'pt-BR': 'pausa' },
    resume: { it: 'riprendi', es: 'reanudar', fr: 'reprendre', de: 'fortsetzen', 'pt-BR': 'retomar' },
    session: { it: 'sessione', es: 'sesión', fr: 'session', de: 'sitzung', 'pt-BR': 'sessão' },
    download: { it: 'scarica', es: 'descargar', fr: 'télécharger', de: 'herunterladen', 'pt-BR': 'baixar' },

    // World
    location: { it: 'luogo', es: 'lugar', fr: 'lieu', de: 'ort', 'pt-BR': 'lugar' },
    date: { it: 'data', es: 'fecha', fr: 'date', de: 'datum', 'pt-BR': 'data' },

    // Campaigns
    selectcampaign: {
        it: 'selezionacampagna', es: 'seleccionarcampaña', fr: 'choisircampagne',
        de: 'kampagnewählen', 'pt-BR': 'selecionarcampanha',
    },

    // Configuration
    setcmd: {
        it: 'canalecomandi', es: 'canalcomandos', fr: 'saloncommandes',
        de: 'befehlskanal', 'pt-BR': 'canalcomandos',
    },
    setsummary: {
        it: 'canaleriassunti', es: 'canalresúmenes', fr: 'salonrésumés',
        de: 'zusammenfassungskanal', 'pt-BR': 'canalresumos',
    },
    setemail: {
        it: 'emailriassunto', es: 'emailresumen', fr: 'emailrésumé',
        de: 'zusammenfassungsmail', 'pt-BR': 'emailresumo',
    },
    language: { it: 'lingua', es: 'idioma', fr: 'langue', de: 'sprache', 'pt-BR': 'idioma' },

    // Meta and recovery
    help: { it: 'aiuto', es: 'ayuda', fr: 'aide', de: 'hilfe', 'pt-BR': 'ajuda' },
    mydata: { it: 'imieidati', es: 'misdatos', fr: 'mesdonnees', de: 'meinedaten', 'pt-BR': 'meusdados' },
    forgetme: { it: 'dimenticami', es: 'olvidame', fr: 'oubliemoi', de: 'vergissmich', 'pt-BR': 'esquecame' },
    recover: { it: 'recupera', es: 'recuperar', fr: 'récupérer', de: 'wiederherstellen', 'pt-BR': 'recuperar' },
};

/** Discord's rule for a chat input command name, applied to every translation. */
export const DISCORD_NAME_PATTERN = /^[-_\p{L}\p{N}]{1,32}$/u;

/** What `name` is called in `locale` — the only name that locale can type. */
export function localizedName(name: string, locale: Locale): string {
    if (locale === 'en') return canonicalCommandName(name);
    return LOCALIZED_COMMAND_NAMES[canonicalCommandName(name)]?.[locale] ?? name;
}

/** The registry name behind a name typed in any language (`ascolta` → `listen`). */
export function canonicalCommandName(name: string): string {
    if (LOCALIZED_COMMAND_NAMES[name]) return name;
    for (const [canonical, translated] of Object.entries(LOCALIZED_COMMAND_NAMES)) {
        if (Object.values(translated).includes(name)) return canonical;
    }
    return name;
}

/**
 * Rewrites every `/command` mentioned in a user-facing string into `locale`.
 *
 * The translations name commands inline ("use `/listen`"), and they had drifted
 * in both directions: the Italian file said `/recover`, the English one said
 * `/riprendi`. Rewriting them here means a name is right because it is resolved,
 * not because six files were kept in step by hand.
 *
 * A leading word character, `/`, `.` or `:` before the slash means it is a URL
 * path, not a command, and is left alone.
 */
export function localizeCommandNames(text: string, locale: Locale): string {
    if (!text.includes('/')) return text;
    return text.replace(/(^|[^\w/.:])\/([\p{L}\p{N}_-]+)/gu, (match, before, name) => {
        const canonical = canonicalCommandName(name.toLowerCase());
        if (!LOCALIZED_COMMAND_NAMES[canonical]) return match;
        return `${before}/${localizedName(canonical, locale)}`;
    });
}

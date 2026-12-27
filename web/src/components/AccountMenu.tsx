import { useEffect, useId, useRef, useState } from 'react';
import { useMe } from '../api/hooks';
import { useLocale, useT, LOCALES, persistLocale, type Locale } from '../i18n';
import { useTheme } from '../context/ThemeContext';
import { THEME_PREFERENCES, type ThemePreference } from '../theme';
import { Icon, type IconName } from './icons';
import { useDialogBehaviour } from './useDialogBehaviour';

const GLYPH: Record<ThemePreference, IconName> = {
    system: 'system',
    light: 'light',
    dark: 'dark',
};

/**
 * Each language in its own words, from the browser rather than from six more
 * strings to translate: `en/it/pt-BR` in a select told a reader who does not
 * already know the codes nothing at all.
 */
function languageName(locale: Locale): string {
    try {
        const name = new Intl.DisplayNames([locale], { type: 'language' }).of(locale);
        return name ? name[0].toLocaleUpperCase(locale) + name.slice(1) : locale;
    } catch {
        return locale;
    }
}

/** Two letters of whoever is signed in; no request to Discord's CDN to say so. */
function initials(name: string): string {
    return name
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .map((word) => word[0] ?? '')
        .join('')
        .toLocaleUpperCase() || '?';
}

/**
 * Who is signed in, and the settings that belong to that person rather than to
 * the page: theme, language, and the way out.
 *
 * They used to sit open in the header, three controls of the same weight as the
 * bell — a language code, a glyph and a full-weight «Log out» — on every page of
 * an archive nobody opens to change their theme. Here the header carries one
 * identity, and the rarely used lives one click inside it.
 */
export function AccountMenu({ onLogout }: { onLogout: () => void }) {
    const { data: me } = useMe();
    const { locale, setLocale } = useLocale();
    const { preference, setPreference } = useTheme();
    const t = useT();
    const panelId = useId();
    const themeLabelId = useId();
    const triggerRef = useRef<HTMLButtonElement>(null);
    const [open, setOpen] = useState(false);
    const panelRef = useDialogBehaviour<HTMLDivElement>(open, () => setOpen(false));

    const name = me?.globalName ?? me?.username ?? '';

    // A menu is dismissed by looking away from it, not only by Escape.
    useEffect(() => {
        if (!open) return;
        function onPointerDown(event: PointerEvent) {
            const target = event.target as Node;
            if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
            setOpen(false);
        }
        document.addEventListener('pointerdown', onPointerDown);
        return () => document.removeEventListener('pointerdown', onPointerDown);
    }, [open, panelRef]);

    return (
        <div className="account-menu">
            <button
                ref={triggerRef}
                type="button"
                className="account-menu__trigger"
                // Named here and not only by the text inside: below 720px that
                // text is `display: none`, which leaves the button nameless to a
                // screen reader — the monogram is decoration.
                aria-label={name || t.nav.account}
                aria-expanded={open}
                aria-controls={panelId}
                onClick={() => setOpen((wasOpen) => !wasOpen)}
            >
                <span className="monogram" aria-hidden="true">{initials(name)}</span>
                <span className="account-menu__name">{name || t.nav.account}</span>
                <Icon name="chevron" className="account-menu__chevron" />
            </button>

            <div className="account-menu__panel" id={panelId} ref={panelRef} hidden={!open}>
                {/* Named in here too: the header shows only the monogram on a phone. */}
                <p className="account-menu__who">{name}</p>

                <div className="account-menu__row">
                    <span id={themeLabelId}>{t.theme.label}</span>
                    <div className="account-menu__choices" role="group" aria-labelledby={themeLabelId}>
                        {THEME_PREFERENCES.map((option) => (
                            <button
                                key={option}
                                type="button"
                                className="icon-button"
                                aria-pressed={option === preference}
                                aria-label={t.theme[option]}
                                title={t.theme[option]}
                                onClick={() => setPreference(option)}
                            >
                                <Icon name={GLYPH[option]} />
                            </button>
                        ))}
                    </div>
                </div>

                <label className="account-menu__row" htmlFor="account-locale">
                    <span>{t.nav.language}</span>
                    <select
                        id="account-locale"
                        value={locale}
                        onChange={(event) => {
                            const next = event.target.value as Locale;
                            setLocale(next);
                            persistLocale(next);
                        }}
                    >
                        {(Object.keys(LOCALES) as Locale[]).map((option) => (
                            <option key={option} value={option}>
                                {languageName(option)}
                            </option>
                        ))}
                    </select>
                </label>

                <button type="button" className="account-menu__logout" onClick={onLogout}>
                    <Icon name="logout" />
                    {t.common.logout}
                </button>
            </div>
        </div>
    );
}

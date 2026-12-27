import { useEffect, useRef, useState } from 'react';
import {
    useCampaignAdminActions,
    useCampaignSettings,
    useCreateCampaign,
} from '../api/hooks';
import { LOCALES, useT, type Locale } from '../i18n';

/**
 * The languages, written the way they are written where they are spoken.
 *
 * Not through `t()`: a list of languages that reads «Italian, Spanish» to an
 * English reader is a list nobody scanning for their own can find.
 */
const LANGUAGE_NAMES: Record<Locale, string> = {
    en: 'English',
    it: 'Italiano',
    es: 'Español',
    fr: 'Français',
    de: 'Deutsch',
    'pt-BR': 'Português (Brasil)',
};
import { FormFeedback } from './FormFeedback';

/**
 * The smallest table there is: whoever runs it and at least one player.
 *
 * The number counts everybody who sits down, the one running it included, so a
 * 1 here is a table of one — which the setup then called finished the moment
 * that single person had a name. The server refuses it too (`MIN_TABLE_PEOPLE`
 * in `services/worldReadiness.ts`); this keeps the field from offering it.
 */
const MIN_TABLE_PEOPLE = 2;

/**
 * The campaign, created or corrected without leaving the page.
 *
 * Every field is required, and none of them is a formality: the year, a place
 * and a party name of the table's own are the three the Bard waits for, and the
 * founding event is what makes the year mean anything. A campaign created with a
 * name alone looked finished, took the active seat, and was then refused at
 * `$listen` — with no way of telling which of the six skipped fields was the one
 * holding it.
 *
 * When the server already has one, the same form comes back filled in. It used
 * to offer «go to the campaign», which did nothing visible: the setup gate sends
 * every page of an unconfigured server straight back here, so the link left and
 * returned on the spot.
 */
export function CampaignForm({
    guildId, readOnly, existing, needsAction, onSaved, onCancel,
}: {
    guildId: string;
    readOnly: boolean;
    /** The campaign being corrected; absent when one is being created. */
    existing: { id: number; name: string } | undefined;
    /**
     * Whether this step is still owed something.
     *
     * The rule of this page, and it holds for every control on it: a button that
     * has to be pressed is the bright one, a button that is merely available in
     * case something was typed wrong keeps the quiet style. Loud everywhere is
     * the same as loud nowhere.
     */
    needsAction?: boolean;
    /** Called with the campaign that was created or corrected. */
    onSaved?: (campaignId: number) => void;
    /** Offered beside the save when there is somewhere to go back to. */
    onCancel?: () => void;
}) {
    const t = useT();
    const create = useCreateCampaign(guildId);
    const campaignId = existing ? String(existing.id) : '';
    const admin = useCampaignAdminActions(campaignId);
    const settings = useCampaignSettings(campaignId);

    const [name, setName] = useState('');
    /**
     * Empty, and asked for.
     *
     * It used to start on the language the site was being read in, which is not
     * an answer to the question: it is the language of whoever happened to open
     * the form. This one drives transcription and the language the recap is
     * written in — a table that plays in Italian and configures the app in
     * English got English summaries and no way of knowing why. A default that is
     * right often enough is worse here than a question, because nobody reads a
     * field that already has something in it.
     */
    const [language, setLanguage] = useState<string>('');
    const [year, setYear] = useState('');
    const [partyName, setPartyName] = useState('');
    const [macro, setMacro] = useState('');
    const [micro, setMicro] = useState('');
    const [originYear, setOriginYear] = useState('');
    const [originEvent, setOriginEvent] = useState('');
    /**
     * How many sit at this table, the one running it included.
     *
     * The seat register only knows who has already turned up, so without a
     * declared size nothing can say who is still missing — only who is present.
     * It is what lets the step below read «due di cinque».
     */
    const [players, setPlayers] = useState('');
    const [saved, setSaved] = useState(false);

    /**
     * Fill the form from the campaign the once, when the edit is opened.
     *
     * Not on every render of `settings.data`: that object's identity changes on
     * any refetch — a window regaining focus is enough — and re-running it would
     * overwrite whatever is half typed, which is the same bug the storage section
     * and the models step both had.
     */
    const filled = useRef(false);
    useEffect(() => {
        if (!existing || !settings.data || filled.current) return;
        filled.current = true;
        setName(settings.data.name);
        setLanguage(settings.data.language ?? '');
        setYear(settings.data.current_year === null ? '' : String(settings.data.current_year));
        setPartyName(settings.data.party_name ?? '');
        setMacro(settings.data.current_macro_location ?? '');
        setMicro(settings.data.current_micro_location ?? '');
        setOriginYear(settings.data.origin_year === null ? '' : String(settings.data.origin_year));
        setOriginEvent(settings.data.origin_event ?? '');
        setPlayers(settings.data.expected_players === null ? '' : String(settings.data.expected_players));
    }, [existing, settings.data]);

    const busy = create.busy || admin.busy;
    const parsedYear = Number.parseInt(year.trim(), 10);
    const parsedOriginYear = Number.parseInt(originYear.trim(), 10);
    const parsedPlayers = Number.parseInt(players.trim(), 10);
    /** Every field, because the server asks for every field. */
    const complete = name.trim() !== '' && language !== '' && Number.isFinite(parsedYear) && partyName.trim() !== ''
        && macro.trim() !== '' && micro.trim() !== ''
        && originEvent.trim() !== '' && Number.isFinite(parsedOriginYear)
        && Number.isFinite(parsedPlayers) && parsedPlayers >= MIN_TABLE_PEOPLE;

    async function submit(event: React.FormEvent) {
        event.preventDefault();
        setSaved(false);
        const fields = {
            name: name.trim(),
            language,
            current_year: parsedYear,
            party_name: partyName.trim(),
            current_macro_location: macro.trim(),
            current_micro_location: micro.trim(),
            origin_year: parsedOriginYear,
            origin_event: originEvent.trim(),
            expected_players: parsedPlayers,
        };

        const result = existing ? await admin.updateSettings(fields) : await create.create(fields);
        if (result) {
            setSaved(true);
            onSaved?.(existing ? existing.id : (result as { id: number }).id);
        }
    }

    return (
        <form className="settings-form" onSubmit={submit}>
            <p className="settings-hint">{t.setup.campaignIntro}</p>

            <label>
                <span>{t.campaignAdmin.name}</span>
                <input value={name} required disabled={readOnly || busy} onChange={(e) => setName(e.target.value)} />
            </label>

            <label>
                <span>{t.campaignAdmin.language}</span>
                <select
                    value={language}
                    required
                    disabled={readOnly || busy}
                    onChange={(e) => setLanguage(e.target.value)}
                >
                    <option value="" disabled>{t.campaignAdmin.languageChoose}</option>
                    {(Object.keys(LOCALES) as Locale[]).map((code) => (
                        <option key={code} value={code}>{LANGUAGE_NAMES[code]}</option>
                    ))}
                </select>
                <small>{t.campaignAdmin.languageHint}</small>
            </label>

            <label>
                <span>{t.campaignAdmin.year}</span>
                <input value={year} required disabled={readOnly || busy} onChange={(e) => setYear(e.target.value)} />
            </label>

            <label>
                <span>{t.campaignAdmin.expectedPlayers}</span>
                <input
                    type="number"
                    min={MIN_TABLE_PEOPLE}
                    max={64}
                    value={players}
                    required
                    disabled={readOnly || busy}
                    onChange={(e) => setPlayers(e.target.value)}
                />
                <small>{t.campaignAdmin.expectedPlayersHint}</small>
            </label>

            <label>
                <span>{t.campaignAdmin.partyName}</span>
                <input
                    value={partyName}
                    required
                    disabled={readOnly || busy}
                    onChange={(e) => setPartyName(e.target.value)}
                />
            </label>

            <label>
                <span>{t.campaignAdmin.originEvent}</span>
                <input
                    value={originEvent}
                    maxLength={400}
                    required
                    placeholder={t.campaignAdmin.yearZeroPlaceholder}
                    disabled={readOnly || busy}
                    onChange={(e) => setOriginEvent(e.target.value)}
                />
                <small>{t.campaignAdmin.originEventHint}</small>
            </label>

            <label>
                <span>{t.campaignAdmin.originYear}</span>
                <input
                    value={originYear}
                    required
                    disabled={readOnly || busy}
                    onChange={(e) => setOriginYear(e.target.value)}
                />
                <small>{t.campaignAdmin.originYearHint}</small>
            </label>

            <label>
                <span>{t.campaignAdmin.macroLocation}</span>
                <input value={macro} required disabled={readOnly || busy} onChange={(e) => setMacro(e.target.value)} />
                <small>{t.campaignAdmin.macroLocationHint}</small>
            </label>

            <label>
                <span>{t.campaignAdmin.microLocation}</span>
                <input value={micro} required disabled={readOnly || busy} onChange={(e) => setMicro(e.target.value)} />
                <small>{t.campaignAdmin.microLocationHint}</small>
            </label>

            <FormFeedback error={create.error ?? admin.error} saved={saved} savedLabel={t.campaignAdmin.saved} />
            {/* Said, not only disabled: a button that will not press and does not
                say why is the complaint the storage Save button collected. */}
            {!complete && <p className="settings-hint" role="status">{t.setup.campaignAllRequired}</p>}
            <div className="ai-credential__row">
                <button
                    type="submit"
                    className={needsAction === false ? undefined : 'primary'}
                    disabled={readOnly || busy || !complete}
                >
                    {existing ? t.campaignAdmin.save : t.campaignAdmin.createCta}
                </button>
                {onCancel && (
                    <button type="button" disabled={busy} onClick={() => { filled.current = false; onCancel(); }}>
                        {t.common.back}
                    </button>
                )}
            </div>
        </form>
    );
}

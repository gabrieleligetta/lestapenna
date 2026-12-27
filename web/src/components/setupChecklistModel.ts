import type { AiProvider, GuildAiSettings, TranscriptionSettings } from '../api/types';
import type { useT } from '../i18n';
import { providerName } from './aiLabels';


export type ChecklistState = 'done' | 'missing' | 'optional';

export interface ChecklistItem {
    id: string;
    label: string;
    detail: string;
    state: ChecklistState;
}

/**
 * What this table still needs before it can record.
 *
 * The settings page used to say it in one line — «this table cannot use AI yet:
 * a key is missing» — which is true and useless: it names one gap out of four
 * and points at nothing. The four are not interchangeable, and each has its own
 * remedy, so each gets its own row.
 *
 * Every figure here is already on the wire. `missing_providers` in particular
 * comes from `checkAiReadiness`, the same function `$listen` consults before
 * refusing to record, so the page and the bot cannot disagree.
 */
export function buildChecklist(
    t: ReturnType<typeof useT>,
    settings: GuildAiSettings,
    transcription: TranscriptionSettings | undefined,
    campaignCount: number | undefined,
): ChecklistItem[] {
    const items: ChecklistItem[] = [];

    // Not «is there any key», but «is there a key for the providers this table's
    // own configuration resolves to». A table entirely on its own hardware needs
    // none, and must not be told it is missing one.
    //
    // «Missing» is also two different things wearing one label. `checkAiReadiness`
    // counts a key the provider has rejected as absent, which is right for
    // deciding whether to record and wrong for telling somebody what to do: a
    // spent account does not need a key pasted in, it needs paying, and the
    // setup wizard would have walked them through re-entering a key that was
    // correct all along. `credentials` already carries the verdict.
    const missing = settings.missing_providers;
    const statusFor = (provider: AiProvider) =>
        settings.credentials.find((credential) => credential.provider === provider)?.verify_status;
    const spent = missing.filter((provider) => statusFor(provider) === 'QUOTA_EXHAUSTED');
    const rejected = missing.filter((provider) => statusFor(provider) === 'AUTH_FAILED');
    const absent = missing.filter((provider) => !spent.includes(provider) && !rejected.includes(provider));
    const names = (providers: AiProvider[]) =>
        providers.map((provider) => providerName(t, provider)).join(', ');
    items.push({
        id: 'keys',
        label: t.setup.checkKeys,
        detail: missing.length === 0 ? t.setup.checkKeysDone
            : absent.length > 0 ? t.setup.checkKeysMissing(names(absent))
                : spent.length > 0 ? t.setup.checkKeysSpent(names(spent))
                    : t.setup.checkKeysRejected(names(rejected)),
        state: missing.length === 0 ? 'done' : 'missing',
    });

    // The guild must choose both groups explicitly. The settings form no longer
    // offers an instance default because it would obscure which of the guild's
    // own verified keys is paying for the work.
    const chosen = settings.quality !== null && settings.fast !== null;
    items.push({
        id: 'models',
        label: t.setup.checkModels,
        detail: chosen ? t.setup.checkModelsDone : t.setup.checkModelsMissing,
        state: chosen ? 'done' : 'missing',
    });

    items.push({
        id: 'transcription',
        label: t.setup.checkTranscription,
        detail: transcription?.usable
            ? t.setup.checkTranscriptionDone
            : transcription?.reason === 'NO_CLOUD_KEY'
                ? t.setup.checkTranscriptionNoKey
                : t.setup.checkTranscriptionMissing,
        state: transcription?.usable ? 'done' : 'missing',
    });

    // BYOB: there is no operator bucket behind this one, so it is a hard gap
    // like transcription and not a degradation — a recording started without it
    // is audio with nowhere to go.
    items.push({
        id: 'storage',
        label: t.setup.checkStorage,
        detail: settings.can_store ? t.setup.checkStorageDone : t.setup.checkStorageMissing,
        state: settings.can_store ? 'done' : 'missing',
    });

    items.push({
        id: 'campaign',
        label: t.setup.checkCampaign,
        detail: (campaignCount ?? 0) > 0 ? t.setup.checkCampaignDone : t.setup.checkCampaignMissing,
        state: (campaignCount ?? 0) > 0 ? 'done' : 'missing',
    });

    return items;
}

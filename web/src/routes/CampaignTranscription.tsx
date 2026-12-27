import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
    useCampaignTranscription,
    useCampaignTranscriptionActions,
    useProviderModels,
    useRemoteWhisperModels,
} from '../api/hooks';
import type { AiModelOption } from '../api/types';
import { ModelSelect } from '../components/ModelSelect';
import { useT } from '../i18n';
import { FormFeedback } from '../components/FormFeedback';

/**
 * Which model turns this campaign's audio into text.
 *
 * **The engine is shown, not chosen.** Picking between the table's own PC and a
 * cloud model is picking who pays, and that belongs to the server: two
 * campaigns sharing a Discord server share the bill. What legitimately differs
 * between them is the model — one played in a noisy room wants the accurate
 * one, another is happy with the fast one — and that is what this section
 * moves.
 */
export function CampaignTranscription({
    campaignId, guildId, readOnly,
}: {
    campaignId: string;
    guildId: string;
    readOnly: boolean;
}) {
    const t = useT();
    const transcription = useCampaignTranscription(campaignId);
    const actions = useCampaignTranscriptionActions(campaignId);
    const engine = transcription.data?.engine ?? null;

    // Only the engine actually in use is asked about: the cloud catalogue is
    // pointless for a table on its own PC, and waking a home PC to list models
    // nobody will pick would be rude.
    const cloud = useProviderModels(guildId, engine === 'cloud' ? (transcription.data?.effective_provider ?? null) : null);
    const batch = useProviderModels(guildId, engine === 'batch' ? 'gemini' : null);
    const remote = useRemoteWhisperModels(guildId, engine === 'remote');

    const [model, setModel] = useState('');
    const [saved, setSaved] = useState(false);

    const effective = transcription.data?.effective_model ?? '';
    useEffect(() => { setModel(effective); }, [effective]);

    if (!transcription.data) return null;

    const options: AiModelOption[] = engine === 'cloud'
        ? cloud.data?.transcription ?? []
        : engine === 'batch'
        ? batch.data?.transcription ?? []
        // The PC's answer carries no prices, and there are none to know — that
        // machine is the table's own. What it does carry is how much each model
        // weighs on that disk.
        : (remote.data?.models ?? []).map((installed) => ({
            id: installed.id,
            label: null,
            recommended: installed.id === remote.data?.current,
            input_per_million: null,
            output_per_million: null,
            per_minute_usd: null,
            per_image_usd: null,
            context_tokens: null,
            runs_on_your_hardware: true,
            included_in_subscription: false,
            size_on_disk_mb: installed.size_on_disk_mb,
        }));

    async function save() {
        const trimmed = model.trim();
        const patch = engine === 'cloud'
            ? { cloud_model: trimmed || null }
            : engine === 'batch'
            ? { batch_model: trimmed || null }
            : { remote_model: trimmed || null };
        if (await actions.save(patch)) setSaved(true);
    }

    return (
        <section className="settings-section">
            <h2>{t.campaignTranscription.title}</h2>
            <p className="settings-hint">{t.campaignTranscription.intro}</p>

            <p className="settings-hint">
                <strong>{t.campaignTranscription.engine}:</strong>{' '}
                {engine === 'remote' && t.campaignTranscription.engineRemote}
                {engine === 'cloud' && t.campaignTranscription.engineCloud}
                {engine === 'batch' && t.campaignTranscription.engineBatch}
                {engine === null && t.campaignTranscription.engineNone}
                {' — '}
                {/* It said where the engine is changed and left the reader to
                    find it: two levels up, in a section of a page this one does
                    not link to anywhere. The sentence is the link now, and it
                    lands on that section rather than at the top of the page. */}
                <Link to={`/guilds/${guildId}/ai#transcription`}>
                    {t.campaignTranscription.engineHint}
                </Link>
            </p>

            {engine === null && (
                <p className="settings-hint">{t.campaignTranscription.notConfigured}</p>
            )}

            {engine !== null && (
                <>
                    <label>
                        <span>{t.campaignTranscription.model}</span>
                        <ModelSelect
                            value={model}
                            options={options}
                            disabled={readOnly || actions.busy}
                            allowEmpty
                            emptyLabel={t.campaignTranscription.followGuild}
                            onChange={(next) => { setModel(next); setSaved(false); }}
                        />
                    </label>

                    {engine === 'cloud' && transcription.data.usd_per_minute !== null && (
                        <p className="model-select__estimate">
                            {t.campaignTranscription.perMinute(
                                `$${transcription.data.usd_per_minute.toFixed(4)}`,
                            )}
                        </p>
                    )}
                    {engine === 'remote' && (
                        <p className="model-select__estimate">{t.campaignTranscription.freeOnYourPc}</p>
                    )}

                    {/* A home PC being off is its normal state, not a failure:
                        the choice can still be made and saved now. */}
                    {remote.data?.reason === 'UNREACHABLE' && (
                        <p className="settings-hint">{t.campaignTranscription.pcOff}</p>
                    )}
                    {remote.data?.reason === 'UNAUTHORIZED' && (
                        <p className="form-error" role="alert">{t.campaignTranscription.pcUnauthorized}</p>
                    )}
                    {transcription.data.reason === 'NO_CLOUD_KEY' && (
                        <p className="form-error" role="alert">{t.campaignTranscription.noKey}</p>
                    )}

                    <FormFeedback error={actions.error} saved={saved} savedLabel={t.campaignTranscription.saved} />

                    <button type="button" disabled={readOnly || actions.busy} onClick={save}>
                        {t.campaignTranscription.save}
                    </button>
                </>
            )}
        </section>
    );
}

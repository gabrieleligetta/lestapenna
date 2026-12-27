import { useState } from 'react';
import { useCampaignFlowActions } from '../api/hooks';
import type { CampaignAiSettings, GeminiTransport } from '../api/types';
import { useT } from '../i18n';
import { FormFeedback } from '../components/FormFeedback';

/**
 * Which of Google's two interfaces this campaign is on, and the switch between them.
 *
 * In the open rather than inside the advanced section: it governs every Gemini call of the
 * campaign, and it decides whether a cache exists and whether Google keeps the conversation.
 * One click is the whole decision, so it saves at once. The request carries the other choices
 * exactly as the server holds them, because the endpoint writes the pipeline as a whole.
 */
export function GeminiModePills({ campaignId, settings, readOnly }: {
    campaignId: string;
    settings: CampaignAiSettings;
    readOnly: boolean;
}) {
    const t = useT();
    const actions = useCampaignFlowActions(campaignId);
    const [saved, setSaved] = useState(false);
    const active = settings.gemini_transport;
    const disabled = readOnly || actions.busy || !settings.gemini_transport_supported;

    async function choose(next: GeminiTransport) {
        if (next === active) return;
        setSaved(false);
        const result = await actions.save(
            settings.agentic_summary,
            settings.tool_calling,
            settings.explicit_cache,
            next,
            settings.service_tier,
            settings.rag_sweep,
        );
        if (result) setSaved(true);
    }

    return (
        <section className="settings-section">
            <h2>{t.summaryFlow.transportTitle}</h2>
            <div className="pill-toggle" role="group" aria-label={t.summaryFlow.transportTitle}>
                {(['chats', 'interactions'] as const).map((mode) => (
                    <button
                        key={mode}
                        type="button"
                        className="pill-toggle__btn"
                        aria-pressed={mode === active}
                        disabled={disabled}
                        onClick={() => void choose(mode)}
                    >
                        {mode === 'chats' ? t.summaryFlow.transportChats : t.summaryFlow.transportInteractions}
                    </button>
                ))}
            </div>
            <p className="settings-hint">
                {!settings.gemini_transport_supported
                    ? t.summaryFlow.transportUnsupported
                    : active === 'chats'
                        ? t.summaryFlow.transportChatsHint
                        : t.summaryFlow.transportInteractionsHint}
            </p>
            <FormFeedback error={actions.error} saved={saved} savedLabel={t.summaryFlow.saved} />
        </section>
    );
}

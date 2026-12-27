import { Link, useParams } from 'react-router-dom';
import { useCampaignAiSettings, useCampaignPermissions } from '../api/hooks';
import { EffectiveTable } from './GuildAiSettingsPage';
import { CampaignAiAdvanced } from './CampaignAiAdvanced';
import { CampaignTranscription } from './CampaignTranscription';
import { CampaignSummaryFlow } from './CampaignSummaryFlow';
import { GeminiModePills } from './GeminiModePills';
import { CampaignEmbedding } from './CampaignEmbedding';
import { useT } from '../i18n';
import { ErrorState, Loading } from '../components/StateViews';
import { ReadOnlyNotice } from '../components/ReadOnlyNotice';

/**
 * The campaign's AI: which model runs each phase, how the session is
 * transcribed, how the summary is written, what is embedded.
 *
 * Its own page, not a section of the campaign settings. It had grown into half
 * of that page — five panels under one heading, below the name of the table and
 * the list of its members — and the server already separates the two the same
 * way, one menu entry each. Deciding who sits at the table and deciding which
 * model writes its chronicle are not the same errand.
 */
export function CampaignAiSettingsPage() {
    const { campaignId = '' } = useParams();
    const t = useT();
    const { canManageMembers, isLoading: permissionsLoading } = useCampaignPermissions(campaignId);
    const ai = useCampaignAiSettings(campaignId);
    const readOnly = !canManageMembers;

    if (permissionsLoading || ai.isLoading) return <Loading />;
    if (ai.isError && !ai.data) {
        return <ErrorState error={ai.error} onRetry={() => ai.refetch()} />;
    }

    return (
        <div className="settings-page">
            <h1>{t.aiSettings.campaignTitle}</h1>
            <p className="settings-hint">{t.aiSettings.campaignIntro}</p>
            {readOnly && <ReadOnlyNotice message={t.campaignAdmin.masterOnly} />}

            {ai.data && (
                <>
                    <section className="settings-section">
                        <h2>{t.aiSettings.effectiveTitle}</h2>
                        <p className="settings-hint">{t.aiSettings.effectiveIntro}</p>
                        <EffectiveTable phases={ai.data.effective} phaseLabel={t.aiSettings.phase} />
                        {/* Masters stay informed about provider and model without
                            gaining access to the keys, which belong to the server. */}
                        {ai.data.can_manage && (
                            <p className="settings-hint">
                                <Link to={`/guilds/${ai.data.guild_id}/ai`}>{t.aiSettings.manageLink}</Link>
                            </p>
                        )}
                    </section>
                    <GeminiModePills campaignId={campaignId} settings={ai.data} readOnly={readOnly} />
                    <CampaignTranscription
                        campaignId={campaignId}
                        guildId={ai.data.guild_id}
                        readOnly={readOnly}
                    />
                    <CampaignEmbedding campaignId={campaignId} readOnly={readOnly} />
                    {/* The pipeline lives inside the advanced section, not
                        above it. Four groups — linear or agentic, the tool
                        interface, the cached transcript, how fast — are four
                        real decisions with real prices, and each one already has the default a table that has never heard
                        of them should have. Left in the open they were the first
                        thing a master met on this page. */}
                    <CampaignAiAdvanced
                        campaignId={campaignId}
                        guildId={ai.data.guild_id}
                        effective={ai.data.effective}
                        overrides={ai.data.overrides}
                        explicitCache={ai.data.explicit_cache}
                        explicitCacheSupported={ai.data.explicit_cache_supported}
                        readOnly={readOnly}
                    >
                        <CampaignSummaryFlow
                            campaignId={campaignId}
                            agentic={ai.data.agentic_summary}
                            toolCalling={ai.data.tool_calling}
                            explicitCache={ai.data.explicit_cache}
                            explicitCacheSupported={ai.data.explicit_cache_supported}
                            geminiTransport={ai.data.gemini_transport}
                            serviceTier={ai.data.service_tier}
                            geminiTransportSupported={ai.data.gemini_transport_supported}
                            ragSweep={ai.data.rag_sweep}
                            readOnly={readOnly}
                        />
                    </CampaignAiAdvanced>
                </>
            )}
        </div>
    );
}

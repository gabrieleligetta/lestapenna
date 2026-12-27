import { Link, useNavigate } from 'react-router-dom';
import { useCampaign } from '../context/CampaignContext';
import { useCampaignMembership, useCharacterActions } from '../api/hooks';
import { useT } from '../i18n';
import { CharacterForm } from '../components/CharacterForm';
import { ErrorState, Loading } from '../components/StateViews';

export function NewCharacterPage() {
    const { guildId, campaignId, overview } = useCampaign();
    const t = useT();
    const navigate = useNavigate();
    const membership = useCampaignMembership(campaignId);
    const actions = useCharacterActions(campaignId);
    const base = `/guilds/${guildId}/campaigns/${campaignId}`;
    const draftKey = `lp_character_draft_${campaignId}`;

    if (membership.isLoading) return <Loading />;
    if (membership.isError) return <ErrorState error={membership.error} />;
    if (!membership.data?.enrolled) {
        return (
            <div className="settings-page character-create-page">
                <header className="settings-page__head">
                    <h1>{t.crud.createTitle(t.entities.characters)}</h1>
                    <p className="settings-intro">{t.characterSheet.joinBeforeCreate}</p>
                    <Link className="back-link" to={base}>{t.nav.overview}</Link>
                </header>
            </div>
        );
    }
    if (membership.data.role === 'MASTER') {
        return (
            <div className="settings-page character-create-page">
                <header className="settings-page__head">
                    <h1>{t.characterSheet.masterTitle}</h1>
                    <p className="settings-intro">{t.characterSheet.masterHint}</p>
                    <Link className="back-link" to={`${base}/party`}>{t.overview.party}</Link>
                </header>
            </div>
        );
    }

    return (
        <div className="settings-page character-create-page">
            <header className="settings-page__head">
                <h1>{t.crud.createTitle(t.entities.characters)}</h1>
                <p className="settings-intro">{overview.name} · {t.overview.party}</p>
                <Link className="back-link" to={`${base}/party`}>{t.overview.party}</Link>
            </header>
            <CharacterForm
                busy={actions.busy}
                error={actions.error}
                draftKey={draftKey}
                ownershipHint={t.characterSheet.biographyOwnershipHint}
                submitLabel={t.characterSheet.create}
                onCancel={() => navigate(`${base}/party`)}
                onSubmit={async (value) => {
                    const created = await actions.createOwn(value);
                    if (created?.short_id) {
                        sessionStorage.removeItem(draftKey);
                        navigate(`${base}/characters/${created.short_id}`);
                    }
                }}
            />
        </div>
    );
}

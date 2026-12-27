import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import {
    useCampaignMembership,
    useCharacterActions,
    useMembershipActions,
    useMyCharacters,
} from '../api/hooks';
import { useT } from '../i18n';
import { Badge } from './Badge';
import { CharacterForm } from './CharacterForm';
import { FormFeedback } from './FormFeedback';
import { Loading } from './StateViews';

/** Setup only: join, recap preference, then the complete first character. */
export function MyCharacterPanel({ campaignId, base }: { campaignId: string; base?: string }) {
    const t = useT();
    const membership = useCampaignMembership(campaignId);
    const membershipActions = useMembershipActions(campaignId);
    const mine = useMyCharacters(campaignId);
    const characterActions = useCharacterActions(campaignId);
    const [email, setEmail] = useState('');

    useEffect(() => setEmail(membership.data?.recap_email ?? ''), [membership.data?.recap_email]);

    if (membership.isLoading) return <Loading />;

    if (!membership.data?.enrolled) {
        return (
            <section className="my-character">
                <h2>{t.characterSheet.title}</h2>
                <p className="settings-hint">{t.characterSheet.none}</p>
                <FormFeedback error={membershipActions.error} />
                <button type="button" className="primary" disabled={membershipActions.busy}
                    onClick={() => void membershipActions.join()}>
                    {t.campaignAdmin.enroll}
                </button>
            </section>
        );
    }

    const active = mine.data?.find((character) => character.status === 'ACTIVE');
    const isDm = membership.data.role === 'MASTER';

    // Do not briefly offer a new-character form while the existing sheet is
    // still on its way. A DM never needs that request to decide this panel.
    if (!isDm && mine.isLoading) return <Loading />;

    function saveEmail(event: FormEvent) {
        event.preventDefault();
        void membershipActions.join(email.trim());
    }

    return (
        <section className="my-character">
            <div className="page-heading">
                <h2>{isDm ? t.characterSheet.masterTitle : t.characterSheet.title}</h2>
                <Badge tone={isDm ? 'success' : 'neutral'}>
                    {isDm ? t.campaignAdmin.roleMaster : t.campaignAdmin.rolePlayer}
                </Badge>
            </div>

            <form className="settings-form membership-form" onSubmit={saveEmail}>
                <label>
                    <span>{t.characterSheet.email}</span>
                    <input type="email" value={email} maxLength={320} disabled={membershipActions.busy}
                        onChange={(event) => setEmail(event.currentTarget.value)} />
                    <small>{t.characterSheet.emailHint}</small>
                </label>
                <FormFeedback error={membershipActions.error} />
                <button type="submit" disabled={membershipActions.busy}>{t.crud.save}</button>
            </form>

            {isDm ? (
                <p className="settings-hint">{t.characterSheet.masterHint}</p>
            ) : active ? (
                <p className="inline-feedback inline-feedback--success" role="status">
                    {active.character_name}
                    {base && active.short_id && <>{' · '}<Link to={`${base}/characters/${active.short_id}`}>{t.crud.edit}</Link></>}
                </p>
            ) : !active ? (
                <CharacterForm
                    busy={characterActions.busy}
                    error={characterActions.error}
                    submitLabel={t.characterSheet.create}
                    onSubmit={async (value) => {
                        const created = await characterActions.createOwn(value);
                        if (created) await mine.refetch();
                    }}
                />
            ) : null}
        </section>
    );
}

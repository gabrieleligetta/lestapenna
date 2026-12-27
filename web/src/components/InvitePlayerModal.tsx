import { useState } from 'react';
import { useCampaignInvite } from '../api/hooks';
import { useT } from '../i18n';
import { ErrorState, Loading } from './StateViews';
import { Modal } from './Modal';

/**
 * How somebody joins a table that has already started.
 *
 * The mechanism was always there — filling in your own sheet is what seats you —
 * but its address was nowhere, so the only way in was for a master to raise the
 * table size and hope the newcomer found the page. This is that address.
 *
 * **Two links and no token.** The site signs in with Discord and nothing else,
 * and a voice the Bard records has to be in the server anyway: a token in front
 * of that would be a second door with the same key, plus an address collected
 * and kept for nothing. So the invitation carries no secret and expires with the
 * Discord invite itself.
 */
export function InvitePlayerModal({ campaignId, open, onClose }: {
    campaignId: string;
    open: boolean;
    onClose: () => void;
}) {
    const t = useT();
    // Asked for only once the dialog is open: minting a Discord invite is a call
    // to Discord, and nobody should pay for it by loading a settings page.
    const invite = useCampaignInvite(campaignId, open);

    return (
        <Modal open={open} onClose={onClose} title={t.invite.title}>
            <p className="settings-hint">{t.invite.intro}</p>
            {invite.isLoading && <Loading />}
            {invite.isError && <ErrorState error={invite.error} />}
            {invite.data && (
                <div className="invite-links">
                    <CopyRow
                        label={t.invite.appLabel}
                        hint={t.invite.appHint}
                        value={invite.data.app_url}
                    />
                    <CopyRow
                        label={t.invite.discordLabel}
                        hint={invite.data.discord_invite_url
                            ? t.invite.discordHint
                            : t.invite.discordMissing}
                        value={invite.data.discord_invite_url}
                    />
                </div>
            )}
        </Modal>
    );
}

/**
 * One link, readable and copyable.
 *
 * `readOnly` rather than disabled: the point of showing the address is that it
 * can be selected by hand when the clipboard is not available — which it is not
 * over plain HTTP, and this app is reachable that way in a home setup.
 */
function CopyRow({ label, hint, value }: { label: string; hint: string; value: string | null }) {
    const t = useT();
    const [copied, setCopied] = useState(false);

    return (
        <label className="invite-link">
            <span>{label}</span>
            {value && (
                <span className="ai-credential__row">
                    <input value={value} readOnly onFocus={(event) => event.target.select()} />
                    <button
                        type="button"
                        onClick={() => {
                            void navigator.clipboard?.writeText(value)
                                .then(() => setCopied(true))
                                .catch(() => setCopied(false));
                        }}
                    >
                        {copied ? t.invite.copied : t.invite.copy}
                    </button>
                </span>
            )}
            <small>{hint}</small>
        </label>
    );
}

import { Link, useParams } from 'react-router-dom';
import { useGuild, useGuildDeck } from '../api/hooks';
import { useT } from '../i18n';
import type { DeckChoice } from '../api/types';
import { ErrorState, Loading } from '../components/StateViews';
import { FormFeedback } from '../components/FormFeedback';
import { DeckPicker } from '../components/DeckPicker';
import { ReadOnlyNotice } from '../components/ReadOnlyNotice';
import { Icon } from '../components/icons';

/**
 * The server's own settings, and today that means its deck.
 *
 * It exists because there was nowhere to put this: a server had a page for its
 * keys, one for the setup and one for a person's own data, and no page about
 * the server itself — so the two links that did exist were piled under the
 * title of the campaigns page, which is a page about campaigns. The rest of
 * what belongs to a server can be added here rather than to whatever page has
 * room.
 *
 * Administering the Discord server is the permission, because the deck is the
 * whole table's: its metal and its symbol are what every card of every campaign
 * is printed with.
 */
export function GuildSettingsPage() {
    const { guildId = '' } = useParams();
    const t = useT();
    const { data: guild, isLoading, isError, error } = useGuild(guildId);
    const deck = useGuildDeck(guildId);

    if (isLoading) return <Loading />;
    if (isError || !guild) return <ErrorState error={error} />;

    const choice: DeckChoice = guild.deck;

    return (
        <div className="settings-page">
            <h1>{t.guildSettings.title} — {guild.name}</h1>
            <p className="settings-intro">{t.guildSettings.intro}</p>

            {/* `ManageGate` keeps a member out of this page altogether; this is
                what is left when the gate lets somebody through because it does
                not know yet — the same red banner as everywhere else. */}
            {!guild.canManage && <ReadOnlyNotice />}

            <section className="settings-section">
                <h2>{t.guildSettings.deckTitle}</h2>
                <p className="settings-hint">{t.guildSettings.deckIntro}</p>

                <DeckPicker
                    seed={guildId}
                    choice={choice}
                    disabled={!guild.canManage || deck.busy}
                    onChange={deck.save}
                />

                <FormFeedback error={deck.error} />
            </section>

            <section className="settings-section">
                <h2>{t.guildSettings.elsewhereTitle}</h2>
                <p className="settings-hint">{t.guildSettings.elsewhereIntro}</p>
                {/* Three plain text links, one of them the whole BYOK
                    configuration, used to carry the same visual weight as this
                    paragraph's own body copy. A destination this consequential
                    needs more presence than a comma-separated aside. */}
                <ul className="settings-link-list">
                    <li>
                        <Link className="settings-link-row" to={`/guilds/${guildId}/ai`}>
                            <Icon name="settings" />
                            <span>{t.aiSettings.nav}</span>
                            <Icon name="chevron" className="settings-link-row__chevron" />
                        </Link>
                    </li>
                    <li>
                        <Link className="settings-link-row" to={`/guilds/${guildId}/setup`}>
                            <Icon name="construction" />
                            <span>{t.setup.nav}</span>
                            <Icon name="chevron" className="settings-link-row__chevron" />
                        </Link>
                    </li>
                    <li>
                        <Link className="settings-link-row" to={`/guilds/${guildId}/privacy`}>
                            <Icon name="sealed" />
                            <span>{t.privacy.nav}</span>
                            <Icon name="chevron" className="settings-link-row__chevron" />
                        </Link>
                    </li>
                </ul>
            </section>
        </div>
    );
}

import { Outlet, Route, Routes, useParams } from 'react-router-dom';
import { LoginPage } from './routes/LoginPage';
import { GuildsPage } from './routes/GuildsPage';
import { CampaignsPage } from './routes/CampaignsPage';
import { CampaignLayout } from './routes/CampaignLayout';
import { CampaignOverviewPage } from './routes/CampaignOverviewPage';
import { PartyPage } from './routes/PartyPage';
import { SessionsArchivePage } from './routes/SessionsArchivePage';
import { SessionReaderPage } from './routes/SessionReaderPage';
import { SessionTranscriptPage } from './routes/SessionTranscriptPage';
import { EntityListPage } from './routes/EntityListPage';
import { EntityDetailPage } from './routes/EntityDetailPage';
import { NotFoundPage } from './routes/NotFoundPage';
import { BardChatPage } from './routes/BardChatPage';
import { ScenesPage } from './routes/ScenesPage';
import { CampaignSettingsPage } from './routes/CampaignSettingsPage';
import { CampaignAiSettingsPage } from './routes/CampaignAiSettingsPage';
import { RemoteServerPage } from './routes/RemoteServerPage';
import { GuildAiSettingsPage } from './routes/GuildAiSettingsPage';
import { GuildSettingsPage } from './routes/GuildSettingsPage';
import { GuildSetupWizard } from './routes/GuildSetupWizard';
import { CampaignSetupPage } from './routes/CampaignSetupPage';
import { NewCharacterPage } from './routes/NewCharacterPage';
import { ManageGate } from './routes/ManageGate';
import { SetupGate } from './routes/SetupGate';
import { GuildPrivacyPage } from './routes/GuildPrivacyPage';
import { RequireAuth } from './routes/RequireAuth';
import { LegalGate } from './routes/LegalGate';
import { AppShell } from './components/AppShell';
import './App.css';

const ENTITY_ROUTES = new Set([
    'characters', 'npcs', 'locations', 'factions', 'quests',
    'inventory', 'artifacts', 'bestiary', 'timeline',
]);

function EntityTypeGate() {
    const { entityType = '' } = useParams();
    return ENTITY_ROUTES.has(entityType) ? <Outlet /> : <NotFoundPage />;
}

/**
 * Layout routes, not wrapper components: RequireAuth and AppShell each mount
 * once and stay mounted across navigations. Wrapping every page individually
 * (the previous shape) remounted the whole chrome on each route change and
 * forced the campaign overview to be the parent of the lists it links to.
 */
function App() {
    return (
        <Routes>
            <Route path="/" element={<LoginPage />} />
            <Route element={<RequireAuth />}>
                {/* Between authentication and the app: we know who they are, and we ask them to read before letting them in.
                    leggere prima di lasciarlo entrare. */}
                <Route element={<LegalGate />}>
                <Route element={<AppShell />}>
                    <Route path="/guilds" element={<GuildsPage />} />
                    {/* The keys belong to the server, not to the campaign: the route sits under the guild. */}
                    {/* Administrators of the Discord server only. The menu has
                        always hidden these two; hiding a link is not a gate, and
                        the address still opened a page that could only ask the
                        API for refusals. The AI settings stay outside on
                        purpose: any member may read which models their table is
                        recorded with. */}
                    <Route element={<ManageGate />}>
                        <Route path="/guilds/:guildId/settings" element={<GuildSettingsPage />} />
                        {/* One page for one computer: the machine belongs to the
                            server, not to a campaign, and not to transcription. */}
                        <Route path="/guilds/:guildId/remote" element={<RemoteServerPage />} />
                    </Route>
                    <Route path="/guilds/:guildId/ai" element={<GuildAiSettingsPage />} />
                    {/* The same settings, walked in the order they depend on. A
                        route rather than a modal: it is long, it is resumable,
                        and it has to be linkable from the bot's refusals. */}
                    <Route path="/guilds/:guildId/setup" element={<GuildSetupWizard />} />
                    {/* The other half of that setup, the half that belongs to one
                        campaign: its world and the names at its table. Outside the
                        gate for the same reason the server's own setup is — a
                        server with no campaign yet is exactly who needs this page,
                        and `new` is how the first one is made. */}
                    <Route
                        path="/guilds/:guildId/campaigns/:campaignId/setup"
                        element={<CampaignSetupPage />}
                    />
                    {/* Your data on this server: a copy, or its erasure. Guild-scoped
                        because that is the scope the erasure actually works on.
                        Outside the setup gate on purpose: a data right cannot be
                        made conditional on somebody finishing a form. */}
                    <Route path="/guilds/:guildId/privacy" element={<GuildPrivacyPage />} />
                    {/* Everything past here needs a configured server. Both
                        halves — the keys and the bucket — run on the table's own
                        account, so neither can be skipped, and a shelf of decks
                        nobody can record into is not worth showing. */}
                    <Route element={<SetupGate />}>
                    <Route path="/guilds/:guildId/campaigns/:campaignId" element={<CampaignLayout />}>
                        <Route index element={<CampaignOverviewPage />} />
                        <Route path="party" element={<PartyPage />} />
                        <Route path="sessions" element={<SessionsArchivePage />} />
                        <Route path="sessions/:sessionId" element={<SessionReaderPage />} />
                        <Route path="sessions/:sessionId/transcript" element={<SessionTranscriptPage />} />
                        <Route path="bard" element={<BardChatPage />} />
                        {/* Before `:entityType`, which would otherwise read
                            `scenes` as a kind of entity. */}
                        <Route path="scenes" element={<ScenesPage />} />
                        <Route path="settings" element={<CampaignSettingsPage />} />
                        {/* Its own entry, like the server's: the campaign's AI was
                            half of the settings page. */}
                        <Route path="ai" element={<CampaignAiSettingsPage />} />
                        <Route path="characters/new" element={<NewCharacterPage />} />
                        {/* Declared after the dedicated static routes so they win the match. */}
                        <Route path=":entityType" element={<EntityTypeGate />}>
                            <Route index element={<EntityListPage />} />
                            <Route path=":entityId" element={<EntityDetailPage />} />
                        </Route>
                    </Route>
                    <Route path="/guilds/:guildId/campaigns" element={<CampaignsPage />} />
                    </Route>
                    <Route path="*" element={<NotFoundPage />} />
                </Route>
                </Route>
            </Route>
        </Routes>
    );
}

export default App;

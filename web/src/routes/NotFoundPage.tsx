import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useT } from '../i18n';
import { Icon } from '../components/icons';

/**
 * Catch-all so an unknown URL renders a page instead of an empty shell and a
 * console warning.
 *
 * It carries an `<h1>` like every other page: `AppShell` derives `document.title`
 * from the first heading inside `<main>`, so a page without one leaves the tab
 * showing whatever was there before.
 */
export function NotFoundPage() {
    const t = useT();
    const { pathname } = useLocation();
    const navigate = useNavigate();
    const campaign = pathname.match(/^\/guilds\/([^/]+)\/campaigns\/([^/]+)/);
    const campaignPath = campaign
        ? `/guilds/${campaign[1]}/campaigns/${campaign[2]}`
        : null;
    const canGoBack = typeof window.history.state?.idx === 'number'
        && window.history.state.idx > 0;
    return (
        <div className="status status-error state-view">
            <Icon name="error" className="state-view__icon" />
            <h1>{t.errors.notFound}</h1>
            <p className="status-hint">{t.errors.notFoundHint}</p>
            <div className="not-found-actions">
                {canGoBack && <button type="button" onClick={() => navigate(-1)}>{t.common.back}</button>}
                {campaignPath && <Link to={campaignPath}>{t.nav.overview}</Link>}
                <Link to="/guilds">{t.nav.servers}</Link>
            </div>
        </div>
    );
}

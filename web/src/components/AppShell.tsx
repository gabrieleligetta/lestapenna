import { useEffect, useRef, useState } from 'react';
import { Link, Outlet, useLocation } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { logout } from '../api/client';
import { useLocale, useT } from '../i18n';
import { clearReturnPath } from '../returnPath';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { MEDIA } from '../breakpoints';
import { Sidebar } from './Sidebar';
import { Breadcrumbs } from './Breadcrumbs';
import { AccountMenu } from './AccountMenu';
import { ReportButton } from './ReportButton';
import { ReportDialog } from './ReportDialog';
import { AiJobBell } from './AiJobBell';
import { AiJobDock } from './AiJobDock';
import { SupportBar } from './SupportBar';
import { useAnyModalOpen } from './modalStack';
import { Icon } from './icons';
import { ResourceProtectionNotice } from './ResourceProtectionNotice';

export function AppShell() {
    const queryClient = useQueryClient();
    const { locale } = useLocale();
    const t = useT();
    const isDesktop = useMediaQuery(MEDIA.lg);
    const modalOpen = useAnyModalOpen();
    const [drawerOpen, setDrawerOpen] = useState(false);
    const [reportOpen, setReportOpen] = useState(false);
    const toggleRef = useRef<HTMLButtonElement>(null);
    const mainRef = useRef<HTMLElement>(null);
    const headerRef = useRef<HTMLElement>(null);
    const previousPath = useRef<string | null>(null);
    const { pathname, hash } = useLocation();
    const guildId = /^\/guilds\/([^/]+)/.exec(pathname)?.[1] ?? null;

    // Reaching the shell means the post-login redirect has been honoured; keeping
    // the stored path around would hijack the next login in this tab.
    useEffect(() => {
        clearReturnPath();
    }, []);

    // Navigating from inside the drawer must dismiss it, or the new page opens
    // underneath a panel that is still covering it.
    useEffect(() => {
        setDrawerOpen(false);
        if (previousPath.current !== null && previousPath.current !== pathname) {
            window.requestAnimationFrame(() => mainRef.current?.focus());
        }
        previousPath.current = pathname;
    }, [pathname]);

    // The browser honours a fragment only on a real page load: after a
    // client-side navigation `/guilds/x/ai#transcription` lands at the top of a
    // long page, which reads exactly like a link that did nothing. The section
    // is usually rendered a few frames later, once its data arrives, so this
    // watches for it rather than looking once.
    // ponytail: a frame poll with a ceiling. A MutationObserver would be exact
    // and is worth it only if something has to wait longer than a second.
    useEffect(() => {
        if (!hash) return;
        const id = decodeURIComponent(hash.slice(1));
        let frames = 0;
        let request = 0;
        const look = () => {
            const target = document.getElementById(id);
            if (target) {
                target.scrollIntoView({ block: 'start' });
                return;
            }
            if (frames++ < 60) request = window.requestAnimationFrame(look);
        };
        request = window.requestAnimationFrame(look);
        return () => window.cancelAnimationFrame(request);
    }, [pathname, hash]);

    useEffect(() => {
        document.documentElement.lang = locale;
        const updateTitle = () => {
            const heading = mainRef.current?.querySelector('h1')?.textContent?.trim();
            document.title = heading ? `${heading} · Lestapenna` : 'Lestapenna';
        };
        updateTitle();
        const observer = new MutationObserver(updateTitle);
        if (mainRef.current) {
            observer.observe(mainRef.current, {
                childList: true,
                subtree: true,
                characterData: true,
            });
        }
        return () => observer.disconnect();
    }, [locale, pathname]);

    async function handleLogout() {
        await logout();
        queryClient.clear();
        window.location.href = '/';
    }

    /*
     * The sticky column is placed from `--app-header-h`, and the header is not
     * exactly that: the token says 4rem and the bar measures 66px, so the menu
     * slid two pixels under it — and further in a language whose controls wrap.
     * Measured here, the number cannot drift from the bar it describes.
     */
    useEffect(() => {
        const header = headerRef.current;
        if (!header) return;
        const write = () => {
            document.documentElement.style.setProperty('--app-header-h', `${header.getBoundingClientRect().height}px`);
        };
        write();
        // Not every environment has the observer — jsdom does not — and a header
        // that is measured once is still better than one that is assumed.
        if (typeof ResizeObserver === 'undefined') {
            window.addEventListener('resize', write);
            return () => window.removeEventListener('resize', write);
        }
        const observer = new ResizeObserver(write);
        observer.observe(header);
        return () => observer.disconnect();
    }, []);

    function dismissDrawer() {
        setDrawerOpen(false);
        window.requestAnimationFrame(() => toggleRef.current?.focus());
    }

    const backgroundInert = drawerOpen && !isDesktop;
    // Every `Modal` portals out of the shell and registers itself, so any open
    // dialog — not just the report one that used to be wired here by hand —
    // takes the shell out of the tab and screen-reader tree.
    // The mobile drawer lives inside `.app-shell`: making the whole shell inert
    // also makes the open drawer ignore every tap in real browsers. Keep only
    // the page regions behind it inert; a portalled modal can still disable the
    // complete shell safely.
    const shellInert = modalOpen;

    return (
        <>
        <div className="app-shell" inert={shellInert || undefined}>
            <a className="skip-link" href="#main-content">
                {t.nav.skipToContent}
            </a>
            <header className="app-header" ref={headerRef}>
                <button
                    ref={toggleRef}
                    type="button"
                    className="icon-button nav-toggle"
                    aria-expanded={drawerOpen}
                    aria-controls="app-sidebar"
                    aria-label={drawerOpen ? t.nav.close : t.nav.menu}
                    onClick={() => setDrawerOpen((open) => !open)}
                >
                    <Icon name={drawerOpen ? 'close' : 'menu'} />
                </button>

                {/* Named on the link: below 720px the wordmark is hidden and the
                    mark's alt is empty, which left an unnamed link. */}
                <Link to="/guilds" className="brand" aria-label="Lestapenna" inert={backgroundInert}>
                    <img
                        className="brand-mark"
                        src={`${import.meta.env.BASE_URL}assets/mark.svg`}
                        alt=""
                        width="32"
                        height="32"
                    />
                    <span>Lestapenna</span>
                </Link>

                <div className="app-header-actions" inert={backgroundInert}>
                    <AiJobBell />
                    <ReportButton onClick={() => setReportOpen(true)} />
                    <AccountMenu onLogout={() => void handleLogout()} />
                </div>
            </header>

            <ResourceProtectionNotice guildId={guildId} inert={backgroundInert} />

            <div className="app-body">
                <Sidebar
                    open={drawerOpen}
                    isDesktop={isDesktop}
                    onClose={() => setDrawerOpen(false)}
                    onDismiss={dismissDrawer}
                />
                {drawerOpen && !isDesktop && (
                    <div
                        className="scrim"
                        onClick={dismissDrawer}
                        aria-hidden="true"
                    />
                )}
                <main
                    ref={mainRef}
                    id="main-content"
                    className="app-main"
                    tabIndex={-1}
                    inert={backgroundInert}
                >
                    <Breadcrumbs />
                    <Outlet />
                </main>
            </div>

            {/* Inside the shell, so an open dialog takes it out of the tab and
                screen-reader tree along with everything else. */}
            <SupportBar inert={backgroundInert} />
        </div>
        <ReportDialog open={reportOpen} onClose={() => setReportOpen(false)} />
        {/* Outside the shell, and therefore outside every dialog and every
            route: work that outlives the panel that asked for it needs a place
            to report from that outlives it too. */}
        <AiJobDock />
        </>
    );
}

import { useEffect, useRef, type KeyboardEvent } from 'react';

export interface TabDefinition {
    id: string;
    label: string;
}

/**
 * One row of tabs over one page.
 *
 * For a page that is several settings which have nothing to do with each other:
 * keys, models, transcription, storage. Stacked, they were a column somebody
 * scrolled through looking for the one they came for, and every one of them was
 * a form — so the page was five forms deep and the save button of the third was
 * a screen away from its own heading.
 *
 * The tab is not state hidden in the component: the caller keeps it, and keeps
 * it in the URL, so that a link into a tab lands in that tab and coming back
 * from a modal does not throw you to the first one.
 *
 * Arrow keys move between tabs and Home/End jump to the ends, because that is
 * what a tab strip does everywhere else and somebody using a keyboard should not
 * have to discover that ours is a row of buttons.
 */
export function Tabs({
    tabs, current, label, onChange,
}: {
    tabs: TabDefinition[];
    current: string;
    /** What this row of tabs is for, for whoever cannot see it. */
    label: string;
    onChange: (id: string) => void;
}) {
    const index = Math.max(tabs.findIndex((tab) => tab.id === current), 0);
    const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

    // A strip with enough tabs to overflow (six, on the guild AI settings
    // page — four fit on the campaign one and never hit this) scrolls the
    // active tab into view on every landing, not only when arrow keys move
    // it: a bookmarked or shared `?tab=costs` link opened the tab correctly
    // but left its own underline scrolled off the right edge on a phone,
    // with nothing on screen saying which tab — if any — was selected.
    useEffect(() => {
        tabRefs.current[index]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }, [index]);

    function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
        const focused = tabRefs.current.findIndex((tab) => tab === event.target);
        const origin = focused >= 0 ? focused : index;
        let next: number | undefined;
        if (event.key === 'ArrowLeft') next = (origin - 1 + tabs.length) % tabs.length;
        if (event.key === 'ArrowRight') next = (origin + 1) % tabs.length;
        if (event.key === 'Home') next = 0;
        if (event.key === 'End') next = tabs.length - 1;
        if (next === undefined) return;

        event.preventDefault();
        tabRefs.current[next]?.focus();
        tabRefs.current[next]?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        onChange(tabs[next].id);
    }

    return (
        <div className="tabs" role="tablist" aria-label={label} onKeyDown={onKeyDown}>
            {tabs.map((tab, tabIndex) => {
                const selected = tab.id === tabs[index].id;
                return (
                    <button
                        ref={(node) => { tabRefs.current[tabIndex] = node; }}
                        key={tab.id}
                        type="button"
                        role="tab"
                        id={`tab-${tab.id}`}
                        aria-selected={selected}
                        aria-controls={`panel-${tab.id}`}
                        // Only the current tab is in the tab order: from there
                        // the arrows move, which is how a tab strip is walked.
                        tabIndex={selected ? 0 : -1}
                        className={`tabs__tab${selected ? ' is-current' : ''}`}
                        onClick={() => onChange(tab.id)}
                    >
                        {tab.label}
                    </button>
                );
            })}
        </div>
    );
}

/**
 * The panel of a tab. Callers normally render only the active one; a form with
 * an explicit unsaved draft may keep it mounted and pass `active={false}`.
 *
 * It carries the same column layout the page had before the tabs arrived: the
 * sections used to be children of `.settings-page`, which is what put air
 * between them, and wrapping them in a plain `<div>` quietly took that away —
 * every section of a tab ran into the next one.
 */
export function TabPanel({
    id,
    children,
    active = true,
}: {
    id: string;
    children: React.ReactNode;
    /** Keep a form mounted while another tab is visible, preserving its draft. */
    active?: boolean;
}) {
    return (
        <div
            className="tabs__panel"
            role="tabpanel"
            id={`panel-${id}`}
            aria-labelledby={`tab-${id}`}
            hidden={!active}
        >
            {children}
        </div>
    );
}

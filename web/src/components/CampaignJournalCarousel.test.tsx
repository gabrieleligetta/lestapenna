import { describe, expect, it, vi } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CampaignSummary } from '../api/types';
import { renderWithProviders } from '../test/renderWithProviders';
import { CampaignJournalCarousel, type CampaignJournalCarouselLabels } from './CampaignJournalCarousel';

const CAMPAIGNS: CampaignSummary[] = [
    {
        id: 7,
        name: 'The Ember Crown',
        isActive: true,
        currentYear: 1492,
        currentLocation: { macro: 'Sword Coast', micro: 'Neverwinter' },
        language: 'en',
        tarotArcanum: 'tower',
        cardGround: null,
        coverUrl: '/api/v1/campaigns/7/cover/thumbnail',
        canWrite: true,
        worldConfigured: true,
        expectedPlayers: 4,
        setupComplete: true,
        canConfigure: true,
        narrators: 1,
    },
    {
        id: 11,
        name: 'Shadows of Barovia',
        isActive: false,
        currentYear: null,
        currentLocation: { macro: 'Barovia', micro: null },
        language: 'en',
        tarotArcanum: 'moon',
        cardGround: null,
        coverUrl: null,
        canWrite: false,
        worldConfigured: true,
        expectedPlayers: 4,
        setupComplete: true,
        canConfigure: true,
        narrators: 1,
    },
    {
        id: 18,
        name: 'Salt and Starlight',
        isActive: false,
        currentYear: 302,
        currentLocation: null,
        language: 'en',
        tarotArcanum: 'star',
        cardGround: null,
        coverUrl: null,
        canWrite: false,
        worldConfigured: true,
        expectedPlayers: 4,
        setupComplete: true,
        canConfigure: true,
        narrators: 1,
    },
];

const LABELS: CampaignJournalCarouselLabels = {
    carousel: 'Campaigns',
    previous: 'Previous',
    next: 'Next',
    active: 'Active',
    year: 'Year',
    location: 'Location',
    arcanumName: (arcanum) => ({ tower: 'The Tower', moon: 'The Moon', star: 'The Star' } as Record<string, string>)[arcanum] ?? arcanum,
    coverAlt: (name) => `Cover of ${name}`,
    needsSetup: 'Still to finish',
};

function renderCarousel() {
    return renderWithProviders(
        <CampaignJournalCarousel campaigns={CAMPAIGNS} guildId="guild-42" labels={LABELS} />,
    );
}

describe('CampaignJournalCarousel', () => {
    it('keeps campaigns as a real ordered list of real links', () => {
        renderCarousel();

        expect(screen.getByRole('list', { name: 'Campaigns' }).tagName).toBe('OL');
        expect(screen.getAllByRole('listitem')).toHaveLength(3);
        expect(screen.getByRole('link', { name: /The Ember Crown/ })).toHaveAttribute(
            'href',
            '/guilds/guild-42/campaigns/7',
        );
        expect(screen.getByRole('link', { name: /Shadows of Barovia/ })).toHaveAttribute(
            'href',
            '/guilds/guild-42/campaigns/11',
        );
    });

    it('renders the campaign state, year and most specific available location', () => {
        renderCarousel();

        expect(screen.getByText('Active')).toBeInTheDocument();
        expect(screen.getByText('1492')).toBeInTheDocument();
        expect(screen.getByText('Sword Coast — Neverwinter')).toBeInTheDocument();
        expect(screen.getByText('Barovia')).toBeInTheDocument();
    });

    it('moves with controls and disables them at the bounds', async () => {
        const user = userEvent.setup();
        renderCarousel();

        const previous = screen.getByRole('button', { name: 'Previous' });
        const next = screen.getByRole('button', { name: 'Next' });
        expect(previous).toBeDisabled();
        expect(screen.getByText('1 / 3')).toBeInTheDocument();

        await user.click(next);
        expect(previous).toBeEnabled();
        expect(screen.getByText('2 / 3')).toBeInTheDocument();

        await user.click(next);
        expect(next).toBeDisabled();
        expect(screen.getByText('3 / 3')).toBeInTheDocument();
    });

    it('brings the chosen card to the middle of the shelf, not to its left edge', async () => {
        const user = userEvent.setup();
        renderCarousel();

        const track = screen.getByRole('list', { name: 'Campaigns' });
        const journals = screen.getAllByRole('listitem');
        const scrollTo = vi.fn();
        Object.defineProperties(track, {
            clientWidth: { configurable: true, value: 600 },
            scrollLeft: { configurable: true, value: 120, writable: true },
            scrollTo: { configurable: true, value: scrollTo },
        });
        vi.spyOn(track, 'getBoundingClientRect').mockReturnValue(new DOMRect(240, 0, 600, 420));
        vi.spyOn(journals[1], 'getBoundingClientRect').mockReturnValue(new DOMRect(760, 0, 280, 400));

        await user.click(screen.getByRole('button', { name: 'Next' }));

        // 120 + (760 - 240) - (600 - 280) / 2: the card ends up centred.
        expect(scrollTo).toHaveBeenCalledWith({
            left: 480,
            behavior: 'smooth',
        });
    });

    it('counts the card nearest the middle as the current one while scrolling', () => {
        renderCarousel();

        const track = screen.getByRole('list', { name: 'Campaigns' });
        const journals = screen.getAllByRole('listitem');
        Object.defineProperty(track, 'clientWidth', { configurable: true, value: 900 });
        vi.spyOn(track, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, 900, 420));
        vi.spyOn(journals[0], 'getBoundingClientRect').mockReturnValue(new DOMRect(-160, 0, 280, 400));
        // Exactly centred: 410 - 100 === (900 - 280) / 2.
        vi.spyOn(journals[1], 'getBoundingClientRect').mockReturnValue(new DOMRect(410, 0, 280, 400));
        vi.spyOn(journals[2], 'getBoundingClientRect').mockReturnValue(new DOMRect(706, 0, 280, 400));

        fireEvent.scroll(track);

        expect(screen.getByText('2 / 3')).toBeInTheDocument();
        expect(screen.getAllByRole('link')[1]).toHaveAttribute('aria-current', 'true');
    });

    it('draws each campaign as its arcanum, with the cover in the medallion when there is one', () => {
        renderCarousel();

        expect(screen.getByText('The Tower')).toBeInTheDocument();
        expect(screen.getByText('The Moon')).toBeInTheDocument();

        const cover = screen.getByRole('img', { name: 'Cover of The Ember Crown' });
        expect(cover).toHaveAttribute('src', '/api/v1/campaigns/7/cover/thumbnail');
        // A campaign with no cover shows the drawing of its arcanum instead,
        // and that is decoration: exactly one picture is announced to a screen
        // reader.
        expect(screen.getAllByRole('img')).toHaveLength(1);
    });

    it('deals cards with the back of the server’s deck, in that deck’s colours', () => {
        const { container } = renderCarousel();

        const backs = container.querySelectorAll<HTMLElement>('.tarot-card__back');
        expect(backs).toHaveLength(3);
        // The deck of guild-42 is the same on every visit and on every machine,
        // so its printing is pinned here rather than recomputed: a gilt deck on
        // a green ground.
        backs.forEach((back) => {
            expect(back.style.getPropertyValue('--tarot-edge')).toBe('#cba45d');
            expect(back.style.getPropertyValue('--tarot-cover')).toBe('#263f2d');
            expect(back.querySelector('.tarot-back__medallion')).toBeInTheDocument();
        });

        // The face is printed in the deck's metal — one deck, one metal — on
        // the campaign's own ground, so a shelf is not six of the same card.
        const card = container.querySelector<HTMLElement>('.tarot-card');
        expect(card!.style.getPropertyValue('--tarot-edge')).toBe('#cba45d');
        expect(card!.style.getPropertyValue('--tarot-cover')).toBe('#163c48');
    });

    it('gives two servers two different decks', () => {
        const first = renderCarousel().container.querySelector<HTMLElement>('.tarot-card__back');
        const other = renderWithProviders(
            <CampaignJournalCarousel campaigns={CAMPAIGNS} guildId="guild-7" labels={LABELS} />,
        ).container.querySelector<HTMLElement>('.tarot-card__back');

        // guild-7's deck is silvered where guild-42's is gilt.
        expect(other!.style.getPropertyValue('--tarot-edge')).not.toBe(
            first!.style.getPropertyValue('--tarot-edge'),
        );
        // A different symbol too, not merely a different colour.
        expect(other!.querySelector('.tarot-back__medallion')!.innerHTML).not.toBe(
            first!.querySelector('.tarot-back__medallion')!.innerHTML,
        );
    });

    it('obeys what the server chose over what its id would draw', () => {
        const { container } = renderWithProviders(
            <CampaignJournalCarousel
                campaigns={[{ ...CAMPAIGNS[0], cardGround: 5 }]}
                guildId="guild-42"
                deck={{ motif: 'star', ground: 1, metal: 'silver' }}
                labels={LABELS}
            />,
        );

        // The back takes the deck's ground and metal…
        const back = container.querySelector<HTMLElement>('.tarot-card__back')!;
        expect(back.style.getPropertyValue('--tarot-cover')).toBe('#163c48');
        expect(back.style.getPropertyValue('--tarot-edge')).toBe('#c2ccda');

        // …while the face keeps the ground this campaign chose for itself, in
        // the deck's metal: one deck, one metal, six colours of card.
        const card = container.querySelector<HTMLElement>('.tarot-card')!;
        expect(card.style.getPropertyValue('--tarot-cover')).toBe('#493543');
        expect(card.style.getPropertyValue('--tarot-edge')).toBe('#c2ccda');
    });

    it('marks an unfinished campaign and sends its card to its own setup, not to itself', () => {
        renderWithProviders(
            <CampaignJournalCarousel
                campaigns={[CAMPAIGNS[0], { ...CAMPAIGNS[1], setupComplete: false }]}
                guildId="guild-42"
                labels={LABELS}
            />,
        );

        const links = screen.getAllByRole('link');
        expect(links[0]).toHaveAttribute('href', '/guilds/guild-42/campaigns/7');
        expect(links[1]).toHaveAttribute('href', '/guilds/guild-42/campaigns/11/setup');

        // One mark, on the card that is owed something.
        expect(screen.getAllByText('Still to finish')).toHaveLength(1);
    });

    it('supports arrow, Home and End keys without requiring drag gestures', () => {
        renderCarousel();
        const links = screen.getAllByRole('link');

        fireEvent.keyDown(links[0], { key: 'End' });
        expect(screen.getByText('3 / 3')).toBeInTheDocument();
        expect(links[2]).toHaveFocus();
        expect(links[2]).toHaveAttribute('aria-current', 'true');

        fireEvent.keyDown(links[2], { key: 'ArrowLeft' });
        expect(screen.getByText('2 / 3')).toBeInTheDocument();

        fireEvent.keyDown(links[1], { key: 'Home' });
        expect(screen.getByText('1 / 3')).toBeInTheDocument();

        fireEvent.keyDown(links[0], { key: 'ArrowRight' });
        expect(screen.getByText('2 / 3')).toBeInTheDocument();
        expect(links.map((link) => link.tabIndex)).toEqual([-1, 0, -1]);
    });
});

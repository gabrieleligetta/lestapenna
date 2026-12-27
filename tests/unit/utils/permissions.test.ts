/**
 * Who governs a server, and above all who does not.
 *
 * `DISCORD_DEVELOPER_ID` grants the maintenance commands on **every** guild
 * served by the instance. For years it had a default value written into the
 * source: on every installation in the world, one specific person was an
 * administrator everywhere without anyone having decided it. Here we defend the
 * opposite — not configured means nobody — and the lockout that default was
 * hiding.
 *
 * The third mechanism these tests used to cover, the appointed `admin_user_id`,
 * is gone: it granted nothing the Discord permission did not, on a page nobody
 * looked at, under a word the site already used for something else.
 */

import { PermissionFlagsBits } from 'discord.js';

const mockConfig = { discord: { developerId: '' } };
jest.mock('../../../src/config', () => ({ config: mockConfig }));

import { isGuildOperator, isInstanceDeveloper } from '../../../src/utils/permissions';

const GUILD = 'gilda-1';
const CHIUNQUE = 'utente-qualsiasi';
const SVILUPPATORE = 'sviluppatore-istanza';

/** A Discord member with or without the server management permissions. */
function member(gestisce: boolean) {
    return { permissions: { has: (flag: bigint) => gestisce && flag === PermissionFlagsBits.ManageGuild } } as any;
}

beforeEach(() => {
    mockConfig.discord.developerId = '';
});

describe('sviluppatore dell\'istanza non configurato', () => {
    it('makes nobody an operator on their own', () => {
        expect(isInstanceDeveloper(CHIUNQUE)).toBe(false);
        expect(isInstanceDeveloper(SVILUPPATORE)).toBe(false);
        expect(isGuildOperator(SVILUPPATORE, GUILD, null)).toBe(false);
    });

    it('does not promote someone arriving with an empty identity', () => {
        // `userId === ''` would be false on its own, but the comparison must not
        // depend on that: the day a call passes an empty string as an identity,
        // global access would open by itself.
        expect(isInstanceDeveloper('')).toBe(false);
        expect(isGuildOperator('', GUILD, null)).toBe(false);
    });

    it('lets whoever manages the server on Discord govern it', () => {
        // The case of someone who has just installed their own instance: without
        // this they would be locked out of their own server's commands.
        expect(isGuildOperator(CHIUNQUE, GUILD, member(true))).toBe(true);
        expect(isGuildOperator(CHIUNQUE, GUILD, member(false))).toBe(false);
    });

    it('denies rather than throwing when the member could not be resolved', () => {
        expect(isGuildOperator(CHIUNQUE, GUILD, undefined)).toBe(false);
        expect(isGuildOperator(CHIUNQUE, GUILD, {} as never)).toBe(false);
    });
});

describe('sviluppatore dell\'istanza configurato', () => {
    beforeEach(() => { mockConfig.discord.developerId = SVILUPPATORE; });

    it('governs everywhere, which is the point of that variable', () => {
        expect(isGuildOperator(SVILUPPATORE, GUILD, null)).toBe(true);
        expect(isGuildOperator(SVILUPPATORE, 'un\'altra-gilda', null)).toBe(true);
    });

    it('does not extend the power to anyone else', () => {
        expect(isGuildOperator(CHIUNQUE, GUILD, member(false))).toBe(false);
    });
});

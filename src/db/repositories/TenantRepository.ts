import { db } from '../client';
import { Tenant } from '../types';

/**
 * Per-guild record.
 *
 * There are no plans, quotas or limits any more: Lestapenna is free and every
 * table uses its own AI keys (BYOK). What a table spent on its own provider
 * account is in `ai_usage_log`.
 */


export const tenantRepository = {

    // =============================================
    // GUILD RECORD
    // =============================================

    getTenant: (guildId: string): Tenant | undefined => {
        return db.prepare('SELECT * FROM tenants WHERE guild_id = ?').get(guildId) as Tenant | undefined;
    },

    /** Returns the guild's row, or a virtual one for guilds not yet registered. */
    getOrDefaultTenant: (guildId: string): Tenant => {
        const existing = db.prepare('SELECT * FROM tenants WHERE guild_id = ?').get(guildId) as Tenant | undefined;
        if (existing) return existing;

        return {
            guild_id: guildId,
            created_at: Date.now(),
            admin_discord_id: null,
        };
    },

    createTenant: (guildId: string, adminDiscordId?: string): void => {
        db.prepare(`
            INSERT INTO tenants (guild_id, created_at, admin_discord_id)
            VALUES (?, ?, ?)
        `).run(guildId, Date.now(), adminDiscordId ?? null);
    },

    upsertTenant: (guildId: string, adminDiscordId?: string): void => {
        db.prepare(`
            INSERT INTO tenants (guild_id, created_at, admin_discord_id)
            VALUES (?, ?, ?)
            ON CONFLICT(guild_id) DO UPDATE SET
                admin_discord_id = COALESCE(excluded.admin_discord_id, tenants.admin_discord_id)
        `).run(guildId, Date.now(), adminDiscordId ?? null);
    },

    listTenants: (): Tenant[] => {
        return db.prepare('SELECT * FROM tenants ORDER BY created_at DESC').all() as Tenant[];
    },
};

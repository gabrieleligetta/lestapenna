import { db } from '../../../src/db';
import { tenantRepository } from '../../../src/db/repositories/TenantRepository';

const TEST_GUILD = 'test_guild_saas_tenant';
const TEST_GUILD_2 = 'test_guild_saas_tenant_2';

function cleanup() {
    db.prepare('DELETE FROM tenants WHERE guild_id LIKE ?').run('test_guild_saas%');
}

/**
 * `tenants` is the guild record. There are no plans, quotas or limits any more:
 * the software is free and every table spends on its own provider account (BYOK).
 */
describe('TenantRepository', () => {
    beforeAll(cleanup);
    afterAll(cleanup);

    describe('Anagrafica gilda', () => {
        it('returns a virtual row for a guild that was never registered', () => {
            const tenant = tenantRepository.getOrDefaultTenant('unknown_guild_xyz');
            expect(tenant.guild_id).toBe('unknown_guild_xyz');
            expect(tenant.admin_discord_id).toBeNull();
            // Virtual: it must not materialize a row.
            expect(tenantRepository.getTenant('unknown_guild_xyz')).toBeUndefined();
        });

        it('creates and retrieves a guild', () => {
            tenantRepository.createTenant(TEST_GUILD, 'admin123');
            const tenant = tenantRepository.getTenant(TEST_GUILD);
            expect(tenant).toBeDefined();
            expect(tenant!.guild_id).toBe(TEST_GUILD);
            expect(tenant!.admin_discord_id).toBe('admin123');
        });

        it('upserts without dropping a known admin', () => {
            tenantRepository.upsertTenant(TEST_GUILD);
            expect(tenantRepository.getTenant(TEST_GUILD)!.admin_discord_id).toBe('admin123');

            tenantRepository.upsertTenant(TEST_GUILD, 'admin456');
            expect(tenantRepository.getTenant(TEST_GUILD)!.admin_discord_id).toBe('admin456');
        });

        it('lists registered guilds', () => {
            tenantRepository.upsertTenant(TEST_GUILD_2, 'admin789');
            const ids = tenantRepository.listTenants().map(t => t.guild_id);
            expect(ids).toContain(TEST_GUILD);
            expect(ids).toContain(TEST_GUILD_2);
        });
    });
});

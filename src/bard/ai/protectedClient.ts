import { randomUUID } from 'crypto';
import { db } from '../../db/client';
import { tenantSecretsRepository } from '../../db/repositories/TenantSecretsRepository';
import { aiResource, resourceProtection, ResourceDependencyBlockedError } from '../../services/resourceProtection';
import { resourcePolicy } from '../../services/resourcePolicy';
import { flagCredential } from './credentials';
import { asProviderCallError, classifyProviderError } from './providerErrors';
import type { ResolvedCredentials } from './types';

/** Rechecked at invocation, even when another process rotated a cached route. */
export function assertCredentialCurrent(creds: ResolvedCredentials): void {
    if (resourceProtection.blocks(creds.scope.guildId, aiResource(creds.provider))) {
        throw new ResourceDependencyBlockedError(creds.scope.guildId, creds.provider);
    }
    if (creds.source === 'none' || !creds.apiKey) {
        resourceProtection.openIncident(creds.scope.guildId, aiResource(creds.provider), 'MISSING');
        throw new ResourceDependencyBlockedError(creds.scope.guildId, creds.provider);
    }
    if (creds.secretKey && creds.credentialVersion !== undefined) {
        const meta = tenantSecretsRepository.getMeta({
            scope: 'guild', scopeId: creds.scope.guildId, secretKey: creds.secretKey,
        });
        if (meta?.updatedAt !== creds.credentialVersion) {
            // A stale route is retryable, but must not mark the replacement bad.
            throw new ResourceDependencyBlockedError(creds.scope.guildId, creds.provider);
        }
    }
}

/**
 * Protect SDK operations, not just route resolution. Native chat objects and
 * pooled compatibility clients share the same durable request/drain boundary.
 * Keep wrappers outside the pool: a shared key must never share tenant state.
 */
export function protectProviderClient<T extends object>(client: T, creds: ResolvedCredentials): T {
    const wrapped = new WeakMap<object, object>();
    const wrap = <V extends object>(value: V): V => {
        const cached = wrapped.get(value);
        if (cached) return cached as V;
        const proxy = new Proxy(value, {
            get(target, property) {
                const member = Reflect.get(target, property, target);
                if (typeof member === 'function') return (...args: unknown[]) => {
                    const id = randomUUID();
                    // The conservative expiry covers the longest cloud request
                    // after a crash; live processes keep renewing the lease.
                    const leaseMs = Math.max(resourcePolicy.leaseMs, 30 * 60_000);
                    // Immediate: it reads, then writes. A deferred one upgrading to a
                    // write while the gateway writes gets SQLITE_BUSY at once, with
                    // no busy_timeout wait (02-12-2026: it failed a whole session).
                    db.transaction(() => {
                        assertCredentialCurrent(creds);
                        db.prepare('INSERT INTO ai_resource_use (id, guild_id, resource, expires_at) VALUES (?, ?, ?, ?)')
                            .run(id, creds.scope.guildId, aiResource(creds.provider), Date.now() + leaseMs);
                    }).immediate();
                    const heartbeat = setInterval(() => {
                        db.prepare('UPDATE ai_resource_use SET expires_at = ? WHERE id = ?')
                            .run(Date.now() + leaseMs, id);
                    }, Math.max(1, Math.floor(resourcePolicy.leaseMs / 3)));
                    heartbeat.unref();
                    const release = () => {
                        clearInterval(heartbeat);
                        db.prepare('DELETE FROM ai_resource_use WHERE id = ?').run(id);
                    };
                    const reject = (error: unknown): never => {
                        const classification = classifyProviderError(creds.provider, error);
                        if (classification.kind === 'AUTH_FAILED' || classification.kind === 'QUOTA_EXHAUSTED') {
                            flagCredential(creds, classification.kind, classification.raw);
                        }
                        throw asProviderCallError(creds.provider, 'provider-operation', error) ?? error;
                    };
                    try {
                        const result = Reflect.apply(member, target, args);
                        if (result && typeof result.then === 'function') {
                            return Promise.resolve(result).catch(reject).finally(release);
                        }
                        release();
                        // Gemini chats.create is synchronous and returns a Chat
                        // whose subsequent sendMessage must also be protected.
                        return result && typeof result === 'object' && typeof result.sendMessage === 'function'
                            ? wrap(result) : result;
                    } catch (error) {
                        release();
                        return reject(error);
                    }
                };
                return member && typeof member === 'object' ? wrap(member) : member;
            },
        });
        wrapped.set(value, proxy);
        return proxy;
    };
    return wrap(client);
}

import { promises as fs } from 'fs';
import type { Dirent } from 'fs';
import * as path from 'path';
import { config } from '../config';
import { operatorObjectStore } from './storageAdapters/s3';
import { assertObjectKey, localObjectPath } from './storageObjectKey';

const validateObjectKey = (key: string) => assertObjectKey(key, 'report');
const localPathFor = (key: string) => localObjectPath(key, config.reportsStorage.localDirectory, 'report');

/**
 * Stores user-submitted bug/issue reports as JSON in the same private bucket
 * as entity media (prefixed `reports/`), so an AI agent can read and triage
 * them without connecting to the production database. Unlike entity media,
 * report JSON is mutable (the agent updates status) and must never be cached
 * as immutable, hence a dedicated storage class rather than reusing
 * {@link import('./entityMediaStorage').EntityMediaStorage} which hardcodes
 * `image/webp` + an immutable cache-control.
 *
 * Driver defaults to `oci` (non-test) so reports from both local preview and
 * production aggregate in the same bucket; the test suite uses `local`.
 */
export class ReportsStorage {
    isEnabled(): boolean {
        return config.reportsStorage.driver !== 'disabled';
    }

    private requireEnabled(): void {
        if (!this.isEnabled()) {
            throw new Error(
                '[ReportsStorage] Disabled. Configure OCI_REPORTS_BUCKET_NAME (or OCI_MEDIA_BUCKET_NAME) with OCI credentials, or set REPORTS_STORAGE_DRIVER=local for a local fallback.',
            );
        }
        if (config.reportsStorage.driver === 'oci' && !config.reportsStorage.bucketName) {
            throw new Error(
                '[ReportsStorage] OCI_REPORTS_BUCKET_NAME (or OCI_MEDIA_BUCKET_NAME) is required when REPORTS_STORAGE_DRIVER=oci.',
            );
        }
    }

    /** List every object key under `prefix` (non-recursive on OCI, recursive on local). */
    async list(prefix: string): Promise<string[]> {
        this.requireEnabled();
        validateObjectKey(prefix);
        if (config.reportsStorage.driver === 'local') {
            const root = path.resolve(config.reportsStorage.localDirectory);
            const out: string[] = [];
            const walk = async (dir: string): Promise<void> => {
                let entries: Dirent[];
                try {
                    entries = await fs.readdir(dir, { withFileTypes: true });
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
                    throw error;
                }
                for (const entry of entries) {
                    const full = path.join(dir, entry.name);
                    if (entry.isDirectory()) {
                        await walk(full);
                    } else {
                        const rel = path.relative(root, full).split(path.sep).join('/');
                        if (rel.startsWith(prefix)) out.push(rel);
                    }
                }
            };
            await walk(root);
            return out.sort();
        }

        const keys: string[] = [];
        let token: string | undefined;
        do {
            const res = await operatorObjectStore(config.reportsStorage.bucketName!).list(prefix, token);
            keys.push(...res.objects.map(obj => obj.key));
            token = res.continuationToken;
        } while (token);
        return keys.sort();
    }

    /** Read an object's bytes. Used by the backend to build the index. */
    async readBuffer(key: string): Promise<Buffer | null> {
        this.requireEnabled();
        validateObjectKey(key);
        if (config.reportsStorage.driver === 'local') {
            try {
                return await fs.readFile(localPathFor(key));
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
                throw error;
            }
        }
        return operatorObjectStore(config.reportsStorage.bucketName!).getBytes(key);
    }

    /** Write a report JSON object with `no-store` (the agent mutates it). */
    async putJson(key: string, body: Buffer): Promise<void> {
        this.requireEnabled();
        validateObjectKey(key);
        if (config.reportsStorage.driver === 'local') {
            const target = localPathFor(key);
            await fs.mkdir(path.dirname(target), { recursive: true });
            const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
            await fs.writeFile(temporary, body, { flag: 'wx' });
            await fs.rename(temporary, target);
            return;
        }
        await operatorObjectStore(config.reportsStorage.bucketName!).putBytes(
            key, body, 'application/json; charset=utf-8', 'no-store',
        );
    }

    /** Write a screenshot WebP variant (immutable is fine — screenshots are never overwritten). */
    async putImage(key: string, body: Buffer): Promise<void> {
        this.requireEnabled();
        validateObjectKey(key);
        if (config.reportsStorage.driver === 'local') {
            const target = localPathFor(key);
            await fs.mkdir(path.dirname(target), { recursive: true });
            const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
            await fs.writeFile(temporary, body, { flag: 'wx' });
            await fs.rename(temporary, target);
            return;
        }
        await operatorObjectStore(config.reportsStorage.bucketName!).putBytes(
            key, body, 'image/webp', 'private, max-age=31536000, immutable',
        );
    }

    async delete(key: string): Promise<void> {
        this.requireEnabled();
        validateObjectKey(key);
        if (config.reportsStorage.driver === 'local') {
            try {
                await fs.unlink(localPathFor(key));
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            }
            return;
        }
        await operatorObjectStore(config.reportsStorage.bucketName!).remove(key);
    }
}

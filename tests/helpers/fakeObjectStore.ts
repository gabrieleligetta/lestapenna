import { createHash } from 'crypto';
import { Readable } from 'stream';
import { promises as fs } from 'fs';
import type { ObjectInfo, ObjectStore } from '../../src/services/objectStore';

/** In-memory provider with real byte streams and injectable transfer faults. */
export class FakeObjectStore implements ObjectStore {
    readonly provider = 'fake';
    readonly container: string;
    readonly objects = new Map<string, Buffer>();
    readonly writes: string[] = [];
    corruptWrites = false;
    beforeWrite?: (key: string) => Promise<void>;
    constructor(readonly id: string, readonly location = `memory://${id}`) { this.container = id; }
    async head(key: string): Promise<ObjectInfo | null> {
        const bytes = this.objects.get(key);
        return bytes ? { key, size: bytes.length, etag: createHash('sha256').update(bytes).digest('hex') } : null;
    }
    async has(key: string) { return this.objects.has(key); }
    async putFile(key: string, file: string) { await this.putBytes(key, await fs.readFile(file)); }
    async putBytes(key: string, bytes: Uint8Array) {
        await this.beforeWrite?.(key);
        this.writes.push(key);
        const stored = Buffer.from(bytes);
        if (this.corruptWrites && stored.length) stored[0] ^= 255;
        this.objects.set(key, stored);
    }
    async putStream(key: string, stream: Readable) {
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        await this.putBytes(key, Buffer.concat(chunks));
    }
    async getStream(key: string) {
        return (await this.getRange(key))?.stream ?? null;
    }
    /** Enough of RFC 7233 to prove the caller forwards the header and frames the answer. */
    async getRange(key: string, range?: string) {
        const bytes = this.objects.get(key);
        if (!bytes) return null;
        const asked = /^bytes=(\d*)-(\d*)$/.exec(range ?? '');
        if (!asked) return { stream: Readable.from([Buffer.from(bytes)]), contentLength: bytes.length };
        const [, from, to] = asked;
        const start = from ? Number(from) : Math.max(0, bytes.length - Number(to || 0));
        const end = from ? Math.min(Number(to || bytes.length - 1), bytes.length - 1) : bytes.length - 1;
        if (start > end) return null; // asked past the end: the store answers 416, we answer 404
        const slice = bytes.subarray(start, end + 1);
        return {
            stream: Readable.from([Buffer.from(slice)]),
            contentLength: slice.length,
            contentRange: `bytes ${start}-${end}/${bytes.length}`,
        };
    }
    async getBytes(key: string) {
        const bytes = this.objects.get(key);
        return bytes ? Buffer.from(bytes) : null;
    }
    async remove(key: string) { this.objects.delete(key); }
    async list(prefix: string) {
        const keys = [...this.objects.keys()].filter(key => key.startsWith(prefix));
        return { objects: await Promise.all(keys.map(async key => (await this.head(key))!)) };
    }
    async signedGetUrl(key: string) { return `${this.location}/${key}`; }
}

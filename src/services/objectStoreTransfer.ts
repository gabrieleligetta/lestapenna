import { createHash } from 'crypto';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';
import type { ObjectStore } from './objectStore';

/** Bounded-memory verification, independent of the source/destination provider. */
export async function objectDigest(store: ObjectStore, key: string): Promise<string | null> {
    const stream = await store.getStream(key);
    if (!stream) return null;
    const hash = createHash('sha256');
    for await (const chunk of stream) hash.update(chunk);
    return hash.digest('hex');
}

export async function copyAndVerifyObject(
    source: ObjectStore,
    destination: ObjectStore,
    key: string,
    destinationKey: string = key,
): Promise<string> {
    const info = await source.head(key);
    if (!info) throw new Error(`Source object is no longer available: ${key}`);
    const sourceStream = await source.getStream(key);
    if (!sourceStream) throw new Error(`Source object cannot be read: ${key}`);
    const hash = createHash('sha256');
    const tee = new Transform({
        transform(chunk, _encoding, done) {
            hash.update(chunk);
            done(null, chunk);
        },
    });
    try {
        await Promise.all([
            pipeline(sourceStream, tee),
            destination.putStream(destinationKey, tee, info.size, info.contentType).catch(error => {
                tee.destroy(error);
                throw error;
            }),
        ]);
    } finally {
        sourceStream.destroy();
        tee.destroy();
    }
    const expected = hash.digest('hex');
    const actual = await objectDigest(destination, destinationKey);
    if (actual !== expected) throw new Error(`Archive checksum mismatch: ${key}`);
    return expected;
}

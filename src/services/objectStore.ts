import type { Readable } from 'stream';

export interface ObjectInfo {
    key: string;
    size: number;
    lastModified?: Date;
    etag?: string;
    contentType?: string;
}

/**
 * Bytes on their way to a browser, with what an HTTP response needs to frame them.
 *
 * A signed URL is the cheaper answer and stays the default — but it points the
 * browser at the table's own store, which only works when that store is on the
 * internet. A self-hosted one on a private network is reachable by this process
 * and by nobody else's browser, so the bytes have to come through here.
 */
export interface ObjectRange {
    stream: Readable;
    /** Length of what is being sent, not of the whole object, when a range was asked for. */
    contentLength?: number;
    /** Present only for a partial response: what a 206 has to echo back. */
    contentRange?: string;
    contentType?: string;
    /** Original object basename, when a compatibility resolver selected it. */
    fileName?: string;
}

export interface ObjectPage {
    objects: ObjectInfo[];
    continuationToken?: string;
}

/** Provider-neutral boundary used by recordings, transcripts and media. */
export interface ObjectStore {
    readonly id: string;
    readonly provider: string;
    readonly container: string;
    /** Canonical physical destination, independent of credentials and profile version. */
    readonly location: string;
    has(key: string): Promise<boolean>;
    head(key: string): Promise<ObjectInfo | null>;
    putFile(key: string, filePath: string, contentType?: string): Promise<void>;
    putBytes(key: string, body: Uint8Array, contentType?: string, cacheControl?: string): Promise<void>;
    putStream(key: string, body: Readable, contentLength?: number, contentType?: string): Promise<void>;
    getStream(key: string): Promise<Readable | null>;
    /** `range` is the request's own `Range` header, forwarded verbatim so the player can seek. */
    getRange(key: string, range?: string): Promise<ObjectRange | null>;
    getBytes(key: string): Promise<Buffer | null>;
    remove(key: string): Promise<void>;
    list(prefix: string, continuationToken?: string): Promise<ObjectPage>;
    signedGetUrl(key: string, expiresInSeconds: number): Promise<string>;
}

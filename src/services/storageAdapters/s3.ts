import {
    DeleteObjectCommand,
    GetObjectCommand,
    HeadObjectCommand,
    ListObjectsV2Command,
    PutObjectCommand,
    S3Client,
    type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import * as fs from 'fs';
import type { Readable } from 'stream';
import type { ObjectRange, ObjectStore } from '../objectStore';
import { config } from '../../config';

let operatorClient: S3Client | undefined;

/** Compatibility for maintenance scripts; application services consume ObjectStore. */
export function getS3Client(): S3Client {
    return operatorClient ??= new S3Client({
        region: config.oci.region,
        endpoint: config.oci.endpoint,
        credentials: { accessKeyId: config.oci.accessKeyId, secretAccessKey: config.oci.secretAccessKey },
        forcePathStyle: true,
        requestChecksumCalculation: 'WHEN_REQUIRED',
    });
}

export function operatorObjectStore(bucket: string): ObjectStore {
    return createS3ObjectStore({
        id: `operator:${bucket}`, provider: 'operator-s3', endpoint: config.oci.endpoint,
        bucket, client: getS3Client(),
    });
}

export function configuredS3ObjectStore(input: {
    id: string; provider: string; bucket: string; endpoint: string; config: S3ClientConfig;
}): ObjectStore {
    return createS3ObjectStore({ ...input, client: new S3Client({
        ...input.config, requestChecksumCalculation: 'WHEN_REQUIRED',
    }) });
}


function isNotFound(error: unknown): boolean {
    const candidate = error as { name?: string; $metadata?: { httpStatusCode?: number } };
    return candidate?.name === 'NotFound' || candidate?.name === 'NoSuchKey'
        || candidate?.$metadata?.httpStatusCode === 404;
}

/** S3-compatible adapter. Endpoint and credentials belong to its profile. */
export function createS3ObjectStore(input: {
    id: string;
    provider: string;
    client: S3Client;
    bucket: string;
    endpoint?: string;
}): ObjectStore {
    const { client, bucket } = input;

    async function getRange(key: string, range?: string): Promise<ObjectRange | null> {
        try {
            const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: range }));
            const stream = response.Body as Readable | undefined;
            if (!stream) return null;
            return {
                stream,
                contentLength: response.ContentLength,
                contentRange: response.ContentRange,
                contentType: response.ContentType,
            };
        } catch (error) {
            if (isNotFound(error)) return null;
            // An unsatisfiable range is the browser asking past the end, not a broken store.
            if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 416) return null;
            throw error;
        }
    }

    return {
        id: input.id,
        provider: input.provider,
        container: bucket,
        location: `${input.endpoint ?? input.provider}/${bucket}`,
        async head(key) {
            try {
                const response = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
                return {
                    key, size: response.ContentLength ?? 0, etag: response.ETag,
                    lastModified: response.LastModified, contentType: response.ContentType,
                };
            } catch (error) {
                if (isNotFound(error)) return null;
                throw error;
            }
        },
        async has(key) {
            try {
                await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
                return true;
            } catch (error) {
                if (isNotFound(error)) return false;
                throw error;
            }
        },
        async putFile(key, filePath, contentType) {
            const contentLength = fs.statSync(filePath).size;
            const body = fs.createReadStream(filePath);
            await new Promise<void>((resolve, reject) => {
                body.once('open', resolve);
                body.once('error', reject);
            });
            try {
                await client.send(new PutObjectCommand({
                    Bucket: bucket, Key: key, Body: body, ContentLength: contentLength, ContentType: contentType,
                }));
            } finally {
                body.destroy();
            }
        },
        async putStream(key, body, contentLength, contentType) {
            await client.send(new PutObjectCommand({
                Bucket: bucket, Key: key, Body: body, ContentLength: contentLength, ContentType: contentType,
            }));
        },
        async putBytes(key, body, contentType, cacheControl) {
            await client.send(new PutObjectCommand({
                Bucket: bucket, Key: key, Body: body, ContentLength: body.byteLength, ContentType: contentType,
                CacheControl: cacheControl,
            }));
        },
        async getStream(key) {
            return (await getRange(key))?.stream ?? null;
        },
        getRange,
        async getBytes(key) {
            try {
                const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
                const body = response.Body as { transformToByteArray?: () => Promise<Uint8Array> } | undefined;
                return body?.transformToByteArray ? Buffer.from(await body.transformToByteArray()) : null;
            } catch (error) {
                if (isNotFound(error)) return null;
                throw error;
            }
        },
        async remove(key) {
            await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
        },
        async list(prefix, continuationToken) {
            const response = await client.send(new ListObjectsV2Command({
                Bucket: bucket, Prefix: prefix, ContinuationToken: continuationToken,
            }));
            return {
                objects: (response.Contents ?? []).flatMap(object => object.Key ? [{
                    key: object.Key,
                    size: object.Size ?? 0,
                    lastModified: object.LastModified,
                    etag: object.ETag,
                }] : []),
                continuationToken: response.NextContinuationToken,
            };
        },
        signedGetUrl(key, expiresInSeconds) {
            return getSignedUrl(
                client,
                new GetObjectCommand({ Bucket: bucket, Key: key }),
                { expiresIn: expiresInSeconds },
            );
        },
    };
}

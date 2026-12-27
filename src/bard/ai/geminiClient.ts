import { GoogleGenAI } from '@google/genai';
import { getPooled, poolCacheKey } from './clientPool';
import { CLOUD_TIMEOUT_MS, fingerprintOf } from './providerFactory';
import { protectProviderClient } from './protectedClient';
import type { ResolvedCredentials } from './types';

/** The shared native Gemini client for one table's credential scope. */
export function getGeminiAi(creds: ResolvedCredentials): GoogleGenAI {
    const cacheKey = poolCacheKey(['gemini-native', fingerprintOf(creds)]);
    return protectProviderClient(getPooled(cacheKey, creds.scope.guildId, () => new GoogleGenAI({
        apiKey: creds.apiKey?.reveal() ?? '',
        // The SDK has no default timeout; keep the existing cloud-call bound.
        httpOptions: { timeout: CLOUD_TIMEOUT_MS },
    })), creds);
}

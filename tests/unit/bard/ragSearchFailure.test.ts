/**
 * A memory that could not be searched is not a memory that holds nothing.
 *
 * `searchKnowledge` used to catch everything and answer `[]`, and production showed
 * the price. A 429 on the embedding model's per-minute quota reached the scene agent
 * as «the campaign remembers nothing about the Dama Pallida»; it wrote `found: false`
 * with thirty-eight fields listed as unrecorded; that brief was cached against the
 * job — so a rate limit lasting one minute decided the scene, and the picture was
 * drawn from nothing and paid for.
 *
 * The fragments were there the whole time: twenty-six of them name her.
 */

const mockEmbedText: any = jest.fn();
jest.mock('../../../src/bard/llm/embeddings', () => ({
    embedText: (...args: unknown[]) => mockEmbedText(...args),
    embedTexts: jest.fn(),
}));

import { KnowledgeSearchError, searchKnowledge } from '../../../src/bard/rag/search';
import { wipeDatabase } from '../../../src/db/maintenance';
import { createCampaign } from '../../../src/db';

/** The real shape: a 429 with the quota text Google sends. */
function rateLimited() {
    return Object.assign(new Error('Quota exceeded for aiplatform.googleapis.com/global_embed_content_requests_per_minute_per_base_model'), {
        status: 429,
        code: 'rate_limit_exceeded',
    });
}

let campaignId: number;

beforeEach(() => {
    wipeDatabase();
    // `scopeForCampaign` refuses a campaign with no guild — there would be nobody to
    // bill — so the campaign has to exist before the search can even be attempted.
    campaignId = createCampaign('gilda-rag', 'Il Giudizio di Caelum');
    mockEmbedText.mockReset();
    jest.useFakeTimers();
});
afterEach(() => jest.useRealTimers());

/** Runs the call with every backoff elapsed instantly. */
async function settled<T>(work: Promise<T>): Promise<T> {
    const outcome = work.then(value => ({ value }), (error: unknown) => ({ error }));
    await jest.runAllTimersAsync();
    const result = await outcome as { value?: T; error?: unknown };
    if ('error' in result && result.error !== undefined) throw result.error;
    return result.value as T;
}

describe('when the campaign memory cannot be searched', () => {
    it('rides out a rate limit instead of reporting an absence', async () => {
        // A per-minute quota is the definition of an error that heals on its own.
        mockEmbedText
            .mockRejectedValueOnce(rateLimited())
            .mockResolvedValueOnce(new Array(8).fill(0.1));

        // No fragments in this database, so the answer is legitimately empty — what
        // matters is that it got there by asking twice rather than by giving up once.
        await expect(settled(searchKnowledge(campaignId, 'Dama Pallida'))).resolves.toEqual([]);
        expect(mockEmbedText).toHaveBeenCalledTimes(2);
    });

    it('raises when the retries are spent, rather than answering «nothing»', async () => {
        mockEmbedText.mockRejectedValue(rateLimited());

        await expect(settled(searchKnowledge(campaignId, 'Dama Pallida')))
            .rejects.toBeInstanceOf(KnowledgeSearchError);
    });

    it('does not retry a failure that will never heal', async () => {
        // A dead key is not a busy minute: retrying it only delays a truth the table
        // has to act on, which is the rule `llm/retry.ts` already encodes.
        mockEmbedText.mockRejectedValue(Object.assign(new Error('API key not valid'), { status: 401 }));

        await expect(settled(searchKnowledge(campaignId, 'Dama Pallida'))).rejects.toBeTruthy();
        expect(mockEmbedText).toHaveBeenCalledTimes(1);
    });
});

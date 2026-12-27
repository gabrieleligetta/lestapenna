/**
 * The guarantees an explicit cache measurement rests on.
 *
 * Two runs of the same session — one with the Gemini cache on, one with it off — are only
 * comparable while the cache is pure transport: the model has to receive the same bytes in the
 * same order either way. That is asserted here rather than hoped for, because if it drifts the
 * comparison stops measuring the cache and starts measuring a prompt change nobody declared.
 */

import { inlineCachedPrefix, type AgentRunOptions } from '../../../src/bard/agent/runtime';
import {
    AGENT_PROMPT_IN_PREFIX,
    sessionAgentSystemPrompt,
    sessionTranscriptPrefix,
    withAgentPrompt,
} from '../../../src/bard/agent/sessionCache';
import { acquireCache, isMissingCacheError, trackedCacheCount } from '../../../src/bard/ai/geminiCache';
import type { ResolvedCredentials } from '../../../src/bard/ai/types';

const creds: ResolvedCredentials = {
    provider: 'gemini',
    apiKey: null,
    source: 'none',
    secretKey: null,
    scope: { guildId: 'g1', campaignId: 2, sessionId: 's1' },
};

function optionsWith(prefixText: string | null, userPrompt: string): AgentRunOptions {
    return {
        ...(prefixText === null ? {} : { cachedPrefix: { key: 'k', sessionId: 's1', text: prefixText } }),
        userPrompt,
    } as AgentRunOptions;
}

describe('cached prefix / inline equivalence', () => {
    it('folds the block back in front of the prompt, separated by one blank line', () => {
        expect(inlineCachedPrefix(optionsWith('BLOCK', 'TASK'))).toBe('BLOCK\n\nTASK');
    });

    it('leaves a prompt untouched when there is no block', () => {
        expect(inlineCachedPrefix(optionsWith(null, 'TASK'))).toBe('TASK');
    });

    it('puts the block first, which is what makes it a cacheable prefix', () => {
        const inlined = inlineCachedPrefix(optionsWith('BLOCK', 'TASK'));
        expect(inlined.indexOf('BLOCK')).toBeLessThan(inlined.indexOf('TASK'));
    });
});

describe('sessionTranscriptPrefix', () => {
    it('is content-addressed, so identical text lands on one cache', () => {
        expect(sessionTranscriptPrefix('s1', 'same').key).toBe(sessionTranscriptPrefix('s1', 'same').key);
    });

    it('separates different text, which is what keeps a multi-act session honest', () => {
        expect(sessionTranscriptPrefix('s1', 'act one').key)
            .not.toBe(sessionTranscriptPrefix('s1', 'act two').key);
    });

    it('separates sessions carrying identical text', () => {
        expect(sessionTranscriptPrefix('s1', 'same').key).not.toBe(sessionTranscriptPrefix('s2', 'same').key);
    });
});

describe('the session index rides in the shared prefix', () => {
    // The analyst, the writer and the quest lifecycle agent each build their prefix on their own.
    // They share one cache only while those three builds agree to the byte.
    const transcript = '[Dungeon Master] Arrivate a Famine, dove Theophile vi aspetta.\n[Tommy] Chiediamo a Theophile della mappa.';

    it('is byte-identical however many agents build it', () => {
        const analyst = sessionTranscriptPrefix('s1', transcript, 999_001);
        const writer = sessionTranscriptPrefix('s1', transcript, 999_001);
        expect(writer).toEqual(analyst);
    });

    it('carries the three answers the agents used to spend their tool budget on', () => {
        const { text } = sessionTranscriptPrefix('s1', transcript, 999_001);
        expect(text.startsWith(`## SESSION TRANSCRIPT\n${transcript}`)).toBe(true);
        expect(text).toContain('## SESSION INDEX');
        expect(text).toContain('### OVERVIEW');
        expect(text).toContain('### CANDIDATE PROPER NAMES');
        expect(text).toContain('### SCENES');
    });

    it('leaves the transcript-only block unchanged when no campaign is given', () => {
        expect(sessionTranscriptPrefix('s1', transcript).text).toBe(`## SESSION TRANSCRIPT\n${transcript}`);
    });
});

describe('sessionAgentSystemPrompt', () => {
    // The three session agents share one cache only while they agree on the system instruction.
    // If a phase ever grows its own, this is the test that says so.
    it('is one string for every phase given the same manifesto', () => {
        expect(sessionAgentSystemPrompt('MANIFESTO')).toBe(sessionAgentSystemPrompt('MANIFESTO'));
    });

    it('carries the manifesto when there is one and stays valid when there is not', () => {
        expect(sessionAgentSystemPrompt('MANIFESTO')).toContain('MANIFESTO');
        expect(sessionAgentSystemPrompt('')).not.toContain('WORLD MANIFESTO');
    });

    it('names no phase, because a cache cannot hold three system instructions', () => {
        const prompt = sessionAgentSystemPrompt('M').toLowerCase();
        expect(prompt).not.toContain('data analyst');
        expect(prompt).not.toContain('fantasy writer');
        expect(prompt).not.toContain('quest lifecycle');
    });
});

describe('acquireCache refuses what cannot pay for itself', () => {
    it('answers null below the API minimum, without calling the API', async () => {
        const before = trackedCacheCount();
        const handle = await acquireCache({
            creds,
            model: 'gemini-3.7-flash',
            key: 's1:short',
            sessionId: 's1',
            text: 'too short to cache',
            systemInstruction: 'sys',
        });
        expect(handle).toBeNull();
        // Nothing was created, so nothing is owed and nothing needs releasing.
        expect(trackedCacheCount()).toBe(before);
    });
});

describe('an expired cache is survivable, not fatal', () => {
    // The TTL is fifteen minutes and a bench retry budget rides out an outage for close to two
    // hours, so a long wait routinely outlives the cache it began with. That has to cost the
    // discount and nothing else.
    it.each([
        ['404 not found', { status: 404, message: 'CachedContent not found' }],
        ['403 permission', { status: 403, message: 'You do not have permission to access CachedContent xyz' }],
        ['message only', { message: 'cached content was not found or has expired' }],
    ])('recognises %s', (_label, error) => {
        expect(isMissingCacheError(error)).toBe(true);
    });

    it.each([
        ['an overloaded provider', { status: 503, message: 'This model is currently experiencing high demand.' }],
        ['a bad request', { status: 400, message: 'Invalid JSON payload' }],
        ['an unrelated 404', { status: 404, message: 'Model not found' }],
        ['nothing at all', {}],
    ])('leaves %s alone', (_label, error) => {
        expect(isMissingCacheError(error)).toBe(false);
    });
});

describe('an agent with its instructions in its own cache', () => {
    const shared = sessionTranscriptPrefix('s1', 'the whole session');

    it('reads exactly what it read before: block, then instructions, then the short ask', () => {
        const own = withAgentPrompt(shared, 'ANALYST INSTRUCTIONS');
        const inlined = inlineCachedPrefix({ cachedPrefix: own, userPrompt: AGENT_PROMPT_IN_PREFIX } as AgentRunOptions);
        expect(inlined).toBe(`${shared.text}\n\nANALYST INSTRUCTIONS\n\n${AGENT_PROMPT_IN_PREFIX}`);
    });

    it('gets a cache of its own, leaving the shared one to the other agents', () => {
        expect(withAgentPrompt(shared, 'ANALYST INSTRUCTIONS').key).not.toBe(shared.key);
    });

    it('stays findable by the end-of-session sweep, which looks for the session id', () => {
        expect(withAgentPrompt(shared, 'X').key.startsWith('s1:')).toBe(true);
    });
});

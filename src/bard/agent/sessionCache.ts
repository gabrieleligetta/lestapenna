/**
 * What the three session agents share so that they can share one Gemini cache.
 *
 * The Analyst, the Writer and the Quest Lifecycle specialist all read the same session transcript,
 * one turn at a time, three phases in a row — about 211.000 input tokens of the same text on a
 * single session. A Gemini cache is bound to one `systemInstruction` and one tool set (the API
 * refuses a request that repeats either), so three agents can share one cache only if they agree
 * on both. This module is that agreement.
 *
 * ## Why one cache and not three
 *
 * Creating a cache costs the full input rate; every reuse costs a tenth. For a block sent K times
 * the saving is `K - (1 + 0,1·K)`, so what matters is how many turns sit behind a single cache.
 * One cache per phase gives K≈2 and saves about 84.000 tokens a session; one cache shared by the
 * three gives K≈6 and saves about 155.000. The production deployments visible upstream (see
 * langchain-google#1619) cache per role instead — correctly, because their roles live across many
 * requests. Ours live for two turns, which is what tips the arithmetic the other way.
 *
 * ## What this actually changes in the prompts, stated plainly
 *
 * Three things, and none of them is the transport:
 *
 *  1. the transcript moves from the tail of each prompt to its head, because a cache is a
 *     *prefix* and cannot be anything else;
 *  2. the system instruction loses its role sentence. This costs nothing that can be measured:
 *     all three user prompts already open by declaring the same role ("You are an expert D&D DATA
 *     ANALYST", "You are an expert D&D FANTASY WRITER", "You are the Quest Lifecycle specialist"),
 *     so the sentence was being said twice;
 *  3. the Quest Lifecycle agent gains the world manifesto, which the other two already had.
 *
 * A cache-on run and a cache-off run both get all three, so a comparison between them still
 * isolates the cache. Whether the reordering itself helps or hurts is a different question, and an
 * open one.
 */

import * as crypto from 'crypto';
import { SessionRagIndex } from './sessionRag';
import { sceneIndex } from './tools';

/**
 * The one system instruction the three session agents share.
 *
 * Deliberately says nothing about which of the three is asking: each user prompt opens with its
 * own role, and a cache cannot hold three different system instructions at once.
 */
export function sessionAgentSystemPrompt(manifesto: string): string {
    return manifesto
        ? `You are part of a D&D chronicle pipeline. Your specific role for this request is stated at the top of the user message. Use the WORLD MANIFESTO as global context, the native tools to verify evidence, and return only valid JSON.\n\nWORLD MANIFESTO:\n${manifesto}`
        : 'You are part of a D&D chronicle pipeline. Your specific role for this request is stated at the top of the user message. Use the native tools to verify evidence and return only valid JSON.';
}

/**
 * The three answers every session agent used to spend its tool budget on, computed once.
 *
 * `get_transcript_overview`, `list_candidate_names` and `list_scenes` depend only on the transcript
 * and on the register, and the register does not move while the session is being summarised: the
 * quest lifecycle runs inside the summary step, before `DOMAIN_APPLIED`. So the three agents get
 * byte-identical answers, which is what lets them sit inside the one shared cache instead of being
 * fetched again — at full price, after the prefix — by every agent on every run. Measured before
 * this: every analyst run on sessions 19-22 spent all three of its tool calls on exactly these.
 */
export function sessionIndexBlock(campaignId: number, text: string): string {
    const rag = new SessionRagIndex(text);
    return [
        '## SESSION INDEX (computed by code from the transcript above — the same answers as get_transcript_overview, list_candidate_names and list_scenes)',
        '### OVERVIEW',
        JSON.stringify(rag.overview()),
        '### CANDIDATE PROPER NAMES (people and places only, with frequency; the transcript spells some of them several ways)',
        JSON.stringify(rag.candidateNames(60)),
        '### SCENES',
        JSON.stringify(sceneIndex(campaignId, rag)),
    ].join('\n');
}

/**
 * The invariant block, and the identity under which it is cached.
 *
 * The key is content-addressed rather than derived from the act number, which keeps the awkward
 * case honest for free: in a single-act session the Analyst, the Writer and the Quest Lifecycle
 * agent are handed byte-identical text and therefore land on one cache, while a multi-act session
 * — where the first two see one act and the third sees the whole session — gets as many caches as
 * there are distinct texts, without anyone having to reason about acts.
 *
 * With a campaign the block also carries the session index. The key hashes the whole block, so an
 * index that ever differed between two agents would cost a second cache, never a wrong one.
 */
export function sessionTranscriptPrefix(sessionId: string, text: string, campaignId?: number): { key: string; sessionId: string; text: string } {
    const block = campaignId === undefined
        ? `## SESSION TRANSCRIPT\n${text}`
        : `## SESSION TRANSCRIPT\n${text}\n\n${sessionIndexBlock(campaignId, text)}`;
    const digest = crypto.createHash('sha256').update(block).digest('hex').slice(0, 16);
    return { key: `${sessionId}:${digest}`, sessionId, text: block };
}

/**
 * The session prefix plus one agent's own instructions: that agent's own cache.
 *
 * The shared prefix covers what every session agent reads — transcript and index. Each agent's
 * instructions came after it, outside the cache, paid in full on every turn. For the Analyst that
 * was about 29k tokens a turn, and since the model started using its turns for real checks
 * (session 22 replay: three lookups, the answer, and the coverage re-check — five turns) it was
 * 146k of its 401k input at full price.
 *
 * Its own cache costs a second creation of the transcript, so it pays from about the second turn:
 * on the session 22 replay, $0,128 → $0,090 on flash. The Writer and the quest lifecycle stay on the
 * shared cache — they rarely take a second turn, and there it would be a loss.
 *
 * The text keeps its order — prefix, then instructions — so the model reads exactly what it read
 * before, and with the cache off `inlineCachedPrefix` puts it back byte for byte followed by
 * `AGENT_PROMPT_IN_PREFIX`.
 */
export function withAgentPrompt(
    prefix: { key: string; sessionId: string; text: string },
    prompt: string,
): { key: string; sessionId: string; text: string } {
    const text = `${prefix.text}\n\n${prompt}`;
    const digest = crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
    return { key: `${prefix.sessionId}:${digest}`, sessionId: prefix.sessionId, text };
}

/** The message an agent whose instructions live in its cached prefix is actually sent. */
export const AGENT_PROMPT_IN_PREFIX =
    'Carry out the task described in the previous message, and return only the final JSON it asks for.';

/**
 * The same ask under programmatic tool calling (`toolCalling: 'code'`), where the reply is a
 * program and never bare JSON. The one-line ask is the last thing the model reads, so saying
 * «return only the JSON» there argued against the script instructions in the system prompt.
 */
export const AGENT_PROMPT_IN_PREFIX_CODE =
    'Carry out the task described in the previous message. Reply with the JavaScript program the '
    + 'system instructions describe: the JSON the task asks for is what you pass to answer(...).';

/**
 * What a prompt says where its transcript used to be.
 *
 * The transcript is now the head of the conversation — cached or inlined, the model sees the same
 * two blocks in the same order — so what stays behind is a pointer to it.
 *
 * The wording is load bearing, and the first attempt got it wrong. «The block at the head of this
 * conversation» reads, to a model that has been asked to write a *program*, as the name of
 * something to go and fetch: on session 1 the code-mode Analyst answered with the raw output of
 * four lookups and no extraction at all, because it had understood the transcript to be a resource
 * rather than the material. So this says, in order, the two things that were being inferred wrongly
 * — the text is already here, and no tool will hand it over.
 */
export const TRANSCRIPT_IN_PREFIX =
    'The session transcript is already above, as the first message of this conversation. '
    + 'Read it there and work from it directly: it is material, not a resource to retrieve. '
    + 'No tool returns it — the transcript tools only search or excerpt what is already in front of you.';

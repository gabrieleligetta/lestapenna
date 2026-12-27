import { TextChannel, EmbedBuilder, Client, MessageCreateOptions } from 'discord.js';
import {
    getExplicitSessionNumber,
    setSessionNumber,
    getSessionAuthor,
    getSessionCampaignId,
    getCampaignById,
    getSessionStartTime,
    getCampaigns,
    getGuildConfig,
    getAudioMixWarning,
    sessionLifecycleRepository,
} from '../db';
import { fetchSessionInfoFromHistory, truncate } from './formatters';
import { splitMessage } from '../utils/discordHelper';
import { config } from '../config';
import { campaignSpeakerName } from '../services/worldReadiness';
import { t, getCampaignLocale, getGuildLocale, dateLocale } from '../i18n';

/**
 * Where this campaign's recap goes.
 *
 * The campaign's own channel first, then the server's, then nothing — and
 * «nothing» means the caller's channel, which is wherever the command was
 * typed. Same shape as `getCampaignLocale ?? getGuildLocale` a few lines below,
 * and for the same reason: two tables on one server want their chronicles in two
 * places, and until now they got one.
 */
export const recapChannelFor = (campaignId: number | null | undefined, guildId: string): string | null => {
    const campaign = campaignId === null || campaignId === undefined ? undefined : getCampaignById(campaignId);
    return campaign?.summary_channel_id || getGuildConfig(guildId, 'summary_channel_id') || null;
};

/**
 * The same block, already on the channel? Compared on what Discord echoes back:
 * the text, or the first embed's title and description. Never throws — failing
 * to look is a reason to send, not to abort the publication.
 */
async function findPublishedBlock(
    channel: TextChannel,
    payload: MessageCreateOptions,
): Promise<string | null> {
    const embed = (payload.embeds?.[0] ?? null) as { title?: string; description?: string } | null;
    if (!payload.content && !embed) return null;
    try {
        const recent = await channel.messages.fetch({ limit: 50 });
        const match = recent.find(message => (
            payload.content
                ? message.content === payload.content
                : message.embeds[0]?.title === embed?.title
                    && message.embeds[0]?.description === (embed?.description ?? null)
        ));
        return match?.id ?? null;
    } catch {
        return null;
    }
}

export async function publishSummary(
    client: Client,
    sessionId: string,
    log: string[],
    defaultChannel: TextChannel,
    isReplay: boolean = false,
    title?: string,
    loot?: Array<{ name: string; quantity?: number; description?: string }>,
    loot_removed?: Array<{ name: string; quantity?: number; description?: string }>,
    quests?: Array<{ title: string; description?: string; status?: string }>,
    narrativeBrief?: string,
    monsters?: Array<{ name: string; status: string }>,
    encounteredNPCs?: Array<{ name: string; role: string | null; status: string; description: string | null }>,
    factionUpdates?: Array<{ name: string; reputation_change?: { value: number; reason: string } }>,
    characterGrowth?: Array<{ name: string; event: string; type: string }>,
    partyAlignmentChange?: { moral_impact?: number; ethical_impact?: number; reason: string },
    artifacts?: Array<{ name: string; status?: string; description?: string }>,
    artifactEvents?: Array<{ name: string; event: string; type: string }>,
    npcEvents?: Array<{ name: string; event: string; type: string }>,
    worldEvents?: Array<{ event: string; type: string }>
) {
    // Resolved from the session, like the language and the session number below:
    // the channel the caller passed in belongs to whoever typed `$termina`, not
    // to the campaign being published.
    const summaryChannelId = recapChannelFor(getSessionCampaignId(sessionId), defaultChannel.guild.id);
    let targetChannel: TextChannel = defaultChannel;
    let discordSummaryChannel: TextChannel | null = null;

    if (summaryChannelId) {
        try {
            const ch = await client.channels.fetch(summaryChannelId);
            if (ch && ch.isTextBased()) {
                discordSummaryChannel = ch as TextChannel;
                targetChannel = discordSummaryChannel;
            }
        } catch (e) {
            console.error("❌ Impossibile recuperare il canale dei riassunti specifico:", e);
        }
    }

    let blockSequence = 0;
    const sendBlock = async (key: string, value: string | MessageCreateOptions) => {
        const raw = typeof value === 'string' ? { content: value } : value;
        const payload = {
            ...raw,
            embeds: raw.embeds?.map(embed => 'toJSON' in embed ? embed.toJSON() : embed),
        } as MessageCreateOptions;
        const blockKey = `${String(blockSequence++).padStart(3, '0')}-${key}`;
        const prepared = sessionLifecycleRepository.preparePublicationMessage(
            sessionId,
            blockKey,
            targetChannel.id,
            JSON.stringify(payload),
        );
        if (prepared.status === 'SENT') return;
        const durablePayload = JSON.parse(prepared.payloadJson) as MessageCreateOptions;
        // SENDING means the previous attempt died between Discord accepting the
        // message and SQLite recording it. `enforceNonce` only deduplicates for
        // a few minutes, and a finalization retry can land hours later, so look
        // for the message before writing it a second time.
        if (prepared.status === 'SENDING') {
            const alreadyThere = await findPublishedBlock(targetChannel, durablePayload);
            if (alreadyThere) {
                sessionLifecycleRepository.markPublicationSent(sessionId, blockKey, alreadyThere);
                return;
            }
        }
        sessionLifecycleRepository.markPublicationSending(sessionId, blockKey);
        try {
            const sent = await targetChannel.send({
                ...durablePayload,
                nonce: prepared.nonce,
                enforceNonce: true,
            });
            sessionLifecycleRepository.markPublicationSent(sessionId, blockKey, sent.id || prepared.nonce);
        } catch (error) {
            sessionLifecycleRepository.markPublicationFailed(sessionId, blockKey, error);
            throw error;
        }
    };

    const sendLongText = async (key: string, content: string) => {
        const chunks = splitMessage(content, 1950).filter(chunk => chunk.trim().length > 0);
        for (let index = 0; index < chunks.length; index++) {
            await sendBlock(`${key}-${index}`, chunks[index]);
        }
    };

    // 1. Check for manually set session number
    let sessionNum = getExplicitSessionNumber(sessionId);
    if (sessionNum !== null) {
        console.log(`[Publish] Sessione ${sessionId}: Usato numero manuale ${sessionNum}`);
    }

    // 2. If replay, try to find original number from history
    if (sessionNum === null && isReplay && discordSummaryChannel) {
        const info = await fetchSessionInfoFromHistory(discordSummaryChannel, sessionId);
        // The number read off an old recap may already belong to another
        // session: adopting it would give the campaign two twelfths. Refused,
        // the auto-assignment below takes over.
        if (info.sessionNumber && setSessionNumber(sessionId, info.sessionNumber).ok) {
            sessionNum = info.sessionNumber;
        }
    }

    // 3. If still null, use intelligent auto-increment from DB
    if (sessionNum === null) {
        const campaignId = getSessionCampaignId(sessionId);
        if (campaignId) {
            sessionNum = sessionLifecycleRepository.assignSessionNumber(sessionId, campaignId);
            console.log(`[Publish] Sessione ${sessionId}: Auto-assegnato numero ${sessionNum} per campagna ${campaignId}`);
        } else {
            // No campaign to number within: nothing else can collide with it.
            sessionNum = 1;
            setSessionNumber(sessionId, sessionNum);
        }
    }

    const authorId = getSessionAuthor(sessionId);
    const campaignId = getSessionCampaignId(sessionId);
    // Published content = the table's language (campaign); falls back to the guild's.
    const locale = campaignId ? getCampaignLocale(campaignId) : getGuildLocale(defaultChannel.guild.id);
    const authorName = (authorId && campaignId ? campaignSpeakerName(campaignId, authorId) : null) || t(locale, 'publish.wanderer');
    const sessionStartTime = getSessionStartTime(sessionId);
    const sessionDate = new Date(sessionStartTime || Date.now());

    const dLocale = dateLocale(locale);
    const dateStr = sessionDate.toLocaleDateString(dLocale);
    const dateShort = sessionDate.toLocaleDateString(dLocale, { day: '2-digit', month: '2-digit', year: '2-digit' });
    const timeStr = sessionDate.toLocaleTimeString(dLocale, { hour: '2-digit', minute: '2-digit' });

    const replayTag = isReplay ? " (REPLAY)" : "";

    // Header with the campaign name when available. The localized session word is
    // re-parsed by fetchSessionInfoFromHistory (formatters.ts): keep them in sync.
    let header = `-${t(locale, 'publish.sessionHeader')} ${sessionNum} - ${dateStr}${replayTag}\n[ID: ${sessionId}]`;
    if (campaignId) {
        const campaigns = getCampaigns(defaultChannel.guild.id);
        const campaign = campaigns.find(c => c.id === campaignId);
        if (campaign) {
            header = `--- ${campaign.name.toUpperCase()} ---\n` + header;
        }
    }

    await sendBlock('header', `\`\`\`diff\n${header}\n\`\`\``);

    if (title) {
        await sendBlock('title', `## 📜 ${title}`);
    }

    await sendBlock('author', `**${authorName}** — ${dateShort}, ${timeStr}`);

    // --- SHORT NARRATIVE RECAP ---
    // A single text (any split into acts has already been reabsorbed
    // upstream), broken into messages only for the Discord limit (safeSend).
    if (narrativeBrief && narrativeBrief.length > 10) {
        await sendBlock('story-heading', t(locale, 'publish.story'));
        await sendLongText('story', narrativeBrief);
        await sendBlock('story-separator', `---`); // Separatore
    }
    // ---------------------------------

    // --- EVENT SUMMARY (LOG) ---
    if (log && log.length > 0) {
        await sendBlock('event-heading', t(locale, 'publish.eventLog'));
        const logText = log.map(entry => `• ${entry}`).join('\n');
        await sendLongText('event-log', logText);
    }

    // --- EMBED 1: the session's core ---
    const embed1 = new EmbedBuilder()
        .setColor("#F1C40F")
        .setTitle(t(locale, 'publish.techRecapTitle'));

    const lootText = (loot && loot.length > 0) ? loot.map(i => {
        const qtyStr = i.quantity && i.quantity > 1 ? ` (x${i.quantity})` : '';
        const descStr = i.description ? ` — *${i.description}*` : '';
        return `• ${i.name}${qtyStr}${descStr}`;
    }).join('\n') : t(locale, 'publish.noLoot');
    embed1.addFields({ name: t(locale, 'publish.lootField'), value: truncate(lootText) });

    if (loot_removed && loot_removed.length > 0) {
        const lootRemovedText = loot_removed.map(i => {
            const qtyStr = i.quantity && i.quantity > 1 ? ` (x${i.quantity})` : '';
            const descStr = i.description ? ` — *${i.description}*` : '';
            return `• ${i.name}${qtyStr}${descStr}`;
        }).join('\n');
        embed1.addFields({ name: t(locale, 'publish.lootRemovedField'), value: truncate(lootRemovedText) });
    }

    const questText = (quests && quests.length > 0) ? quests.map(q => {
        if (typeof q === 'string') return `• ${q}`;
        const statusEmoji = q.status === 'COMPLETED' ? '✅' :
            q.status === 'FAILED' ? '❌' :
                q.status === 'DROPPED' ? '🗑️' : '⚔️';
        return `${statusEmoji} **${q.title}**${q.description ? ` - ${q.description}` : ''}`;
    }).join('\n') : t(locale, 'publish.noQuests');
    embed1.addFields({ name: t(locale, 'publish.questsField'), value: truncate(questText) });

    let monsterText = t(locale, 'publish.none');
    if (monsters && monsters.length > 0) {
        monsterText = monsters.map(monster => {
            const statusEmoji = monster.status === 'DEFEATED' ? '💀' :
                monster.status === 'FLED' ? '🏃' :
                    monster.status === 'ALIVE' ? '⚔️' : '❓';
            return `${statusEmoji} **${monster.name}**`;
        }).join('\n');
    }
    embed1.addFields({ name: t(locale, 'publish.monstersField'), value: truncate(monsterText) });

    let npcText = t(locale, 'publish.none');
    if (encounteredNPCs && encounteredNPCs.length > 0) {
        npcText = encounteredNPCs.map(npc => {
            const statusEmoji = npc.status === 'DEAD' ? '💀' :
                npc.status === 'HOSTILE' ? '⚔️' :
                    npc.status === 'FRIENDLY' ? '🤝' :
                        npc.status === 'NEUTRAL' ? '🔷' : '✅';
            const roleText = npc.role ? ` *${npc.role}*` : '';
            return `${statusEmoji} **${npc.name}**${roleText}`;
        }).join('\n');
    }
    embed1.addFields({ name: t(locale, 'publish.npcsField'), value: truncate(npcText) });

    // 🆕 If the mix lost audio (missing/corrupt files, failed stems), say so here instead
    // of leaving it only in the server logs — see sessionMixer.ts.
    const audioMixWarning = getAudioMixWarning(sessionId);
    if (audioMixWarning && audioMixWarning.length > 0) {
        const reasonLabel: Record<string, string> = {
            missing: t(locale, 'publish.audioReasonMissing'),
            corrupt: t(locale, 'publish.audioReasonCorrupt'),
            stem_failed: t(locale, 'publish.audioReasonStemFailed')
        };
        const warningText = audioMixWarning
            .map(f => `• ${f.filename} (${reasonLabel[f.reason] || f.reason})`)
            .join('\n');
        embed1.addFields({ name: t(locale, 'publish.audioIncompleteField'), value: truncate(warningText) });
    }

    // The CTA lives here, on the recap, and not only on `$stop`: a session can
    // also end through the auto-leave (bootstrap/voiceState.ts) or the hard cap
    // (services/sessionHardCap.ts), and a nudge attached to the command would
    // simply miss those. This footer is on the one message every path produces —
    // and it arrives when the bot has just delivered something, which is the
    // only moment asking is fair.
    // COMMUNITY_NUDGES=false silences this too: «no message volunteers it» has
    // to mean every message, or the setting is a half-promise.
    // The AI line is not a nudge and ignores COMMUNITY_NUDGES: the AI Act
    // (Art. 50) wants generated text labelled where people read it.
    const footer = [t(locale, 'publish.aiFooter')];
    if (config.links.nudgesEnabled && config.links.webAppUrl) {
        footer.push(t(locale, 'community.summaryFooter', { url: config.links.webAppUrl }));
    }
    embed1.setFooter({ text: footer.join('\n') });

    await sendBlock('core', { embeds: [embed1] });

    // --- EMBED 2: developments (only if there is at least one field) ---
    const embed2 = new EmbedBuilder()
        .setColor("#9B59B6")
        .setTitle(t(locale, 'publish.developmentsTitle'));

    let embed2HasFields = false;

    const reputationUpdates = factionUpdates?.filter(f => f.reputation_change);
    if (reputationUpdates && reputationUpdates.length > 0) {
        const repText = reputationUpdates.map(f => {
            const val = f.reputation_change!.value;
            const sign = val >= 0 ? '+' : '';
            const arrow = val > 0 ? '⬆️' : val < 0 ? '⬇️' : '➡️';
            return `${arrow} **${f.name}**: ${sign}${val}\n*${f.reputation_change!.reason}*`;
        }).join('\n');
        embed2.addFields({ name: t(locale, 'publish.reputationField'), value: truncate(repText) });
        embed2HasFields = true;
    }

    if (partyAlignmentChange) {
        const moralVal = partyAlignmentChange.moral_impact ?? 0;
        const ethicalVal = partyAlignmentChange.ethical_impact ?? 0;
        const moralSign = moralVal >= 0 ? '+' : '';
        const ethicalSign = ethicalVal >= 0 ? '+' : '';
        const moralArrow = moralVal > 0 ? '⬆️' : moralVal < 0 ? '⬇️' : '➡️';
        const ethicalArrow = ethicalVal > 0 ? '⬆️' : ethicalVal < 0 ? '⬇️' : '➡️';
        const alignText = `${moralArrow} ${t(locale, 'publish.alignmentMoral')}: **${moralSign}${moralVal}**\n${ethicalArrow} ${t(locale, 'publish.alignmentEthical')}: **${ethicalSign}${ethicalVal}**\n*${partyAlignmentChange.reason}*`;
        embed2.addFields({ name: t(locale, 'publish.alignmentField'), value: truncate(alignText) });
        embed2HasFields = true;
    }

    const artifactLines: string[] = [];
    if (artifacts && artifacts.length > 0) {
        artifacts.forEach(a => {
            const statusEmoji = a.status === 'DESTROYED' ? '💥' : a.status === 'LOST' ? '❓' : a.status === 'DORMANT' ? '💤' : '✨';
            artifactLines.push(`${statusEmoji} **${a.name}**`);
        });
    }
    if (artifactEvents && artifactEvents.length > 0) {
        artifactEvents.forEach(e => {
            const typeEmoji = e.type === 'DISCOVERY' ? '🔍' : e.type === 'ACTIVATION' ? '⚡' :
                e.type === 'DESTRUCTION' ? '💥' : (e.type === 'CURSE' || e.type === 'CURSE_REVEAL') ? '🩸' :
                e.type === 'TRANSFER' ? '🔄' : e.type === 'REVELATION' ? '💡' :
                e.type === 'OBSERVATION' ? '👁️' : e.type === 'MANUAL_UPDATE' ? '✏️' : '📜';
            artifactLines.push(`${typeEmoji} **${e.name}**: ${e.event}`);
        });
    }
    if (artifactLines.length > 0) {
        embed2.addFields({ name: t(locale, 'publish.artifactsField'), value: truncate(artifactLines.join('\n')) });
        embed2HasFields = true;
    }

    if (characterGrowth && characterGrowth.length > 0) {
        const growthText = characterGrowth.map(g => {
            const typeEmoji = g.type === 'TRAUMA' ? '💔' : g.type === 'ACHIEVEMENT' ? '🏆' :
                g.type === 'RELATIONSHIP' ? '🤝' : g.type === 'BACKGROUND' ? '📖' : '🎯';
            return `${typeEmoji} **${g.name}**: ${g.event}`;
        }).join('\n');
        embed2.addFields({ name: t(locale, 'publish.growthField'), value: truncate(growthText) });
        embed2HasFields = true;
    }

    const significantNpcTypes = new Set(['BETRAYAL', 'DEATH', 'REVELATION', 'ALLIANCE', 'COMBAT']);
    const significantNpcEvents = (npcEvents || []).filter(e => significantNpcTypes.has(e.type));
    if (significantNpcEvents.length > 0) {
        const npcEventsText = significantNpcEvents.map(e => {
            const typeEmoji = e.type === 'DEATH' ? '💀' : e.type === 'BETRAYAL' ? '🗡️' :
                e.type === 'REVELATION' ? '💡' : e.type === 'ALLIANCE' ? '🤝' :
                e.type === 'COMBAT' ? '⚔️' : '📋';
            return `${typeEmoji} **${e.name}**: ${e.event}`;
        }).join('\n');
        embed2.addFields({ name: t(locale, 'publish.significantNpcsField'), value: truncate(npcEventsText) });
        embed2HasFields = true;
    }

    if (worldEvents && worldEvents.length > 0) {
        const worldEventsText = worldEvents.map(e => {
            const typeEmoji = e.type === 'WAR' ? '⚔️' : e.type === 'POLITICS' ? '🏛️' :
                e.type === 'DISCOVERY' ? '🔍' : e.type === 'CALAMITY' ? '🌋' :
                e.type === 'SUPERNATURAL' ? '✨' : e.type === 'DISASTER' ? '🔥' :
                e.type === 'MYTH' ? '📖' : e.type === 'RELIGION' ? '🙏' :
                e.type === 'BIRTH' ? '🌱' : e.type === 'DEATH' ? '💀' :
                e.type === 'CONSTRUCTION' ? '🏗️' : '🌍';
            return `${typeEmoji} ${e.event}`;
        }).join('\n');
        embed2.addFields({ name: t(locale, 'publish.worldChronicleField'), value: truncate(worldEventsText) });
        embed2HasFields = true;
    }

    if (embed2HasFields) {
        await sendBlock('developments', { embeds: [embed2] });
    }
    // ------------------------------------

    if (targetChannel.id !== defaultChannel.id) {
        // Status notice in the command channel: guild language, not campaign language.
        await defaultChannel.send(t(getGuildLocale(defaultChannel.guild.id), 'publish.sentTo', { id: sessionId, channel: targetChannel.id }));
    }

    console.log(`📨 Riassunto inviato per sessione ${sessionId} nel canale ${targetChannel.name}!`);
}

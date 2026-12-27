/**
 * Reporter - Main Entry Point
 */

import * as fs from 'fs';
import { getCampaignById, getExplicitSessionNumber, getSessionStartTime, getSessionTravelLog, getSessionEncounteredNPCs, getSessionGuildId } from '../db';
import { sessionMasterExists } from '../services/backup';
import { config } from '../config';
import { archiveSessionTranscripts } from './archives';
import { ArchiveResult } from './types';
import { sendEmail, getRecipients } from './email';
import { buildSessionDiagnosticsAttachment } from '../services/audioDiagnostics';
import { dateLocale, eventTypeLabel, getCampaignLocale, t } from '../i18n';

export { processSessionReport } from './generator';
export { archiveSessionTranscripts } from './archives';
export { sendTestEmail } from './testing';

export async function sendSessionRecap(
    sessionId: string,
    campaignId: number,
    log: string[],
    loot?: Array<{ name: string; quantity?: number; description?: string }>,
    lootRemoved?: Array<{ name: string; quantity?: number; description?: string }>,
    narrativeBrief?: string,
    fullNarrative?: string,
    monsters?: Array<{ name: string; status: string }>,
    quests?: Array<{ title: string; description?: string; status?: string }>,
    factionUpdates?: Array<{ name: string; reputation_change?: { value: number; reason: string } }>,
    characterGrowth?: Array<{ name: string; event: string; type: string }>,
    partyAlignmentChange?: { moral_impact?: number; ethical_impact?: number; reason: string },
    artifacts?: Array<{ name: string; status?: string; description?: string }>,
    artifactEvents?: Array<{ name: string; event: string; type: string }>,
    /** An earlier run already attempted the recap: archive, never send it twice. */
    archiveOnly = false,
): Promise<{ archived: true; email: 'sent' | 'disabled' | 'skipped' | 'failed' }> {

    // 1. Generation and archiving (always, even when email is disabled)
    // `raw` is absent for a session whose raw text now lives only on the bucket.
    const filePaths: ArchiveResult = await archiveSessionTranscripts(sessionId, campaignId, fullNarrative);

    if (archiveOnly || process.env.EMAIL_ENABLED !== 'true') {
        console.log(`[Reporter] ✉️ ${archiveOnly ? 'Email already attempted: archive only' : 'Email disabilitata'}`);
        if (filePaths) {
            try {
                if (fs.existsSync(filePaths.cleaned)) fs.unlinkSync(filePaths.cleaned);
                if (filePaths.raw && fs.existsSync(filePaths.raw)) fs.unlinkSync(filePaths.raw);
                if (filePaths.summary && fs.existsSync(filePaths.summary)) fs.unlinkSync(filePaths.summary);
            } catch (e) { }
        }
        return { archived: true, email: 'disabled' };
    }

    try {
        const campaign = getCampaignById(campaignId);
        // The narrative inside this mail is already written in the table's language
        // (`aiOutputDirective`); everything around it used to be hardcoded Italian,
        // so a Spanish table got a Spanish story in an Italian envelope.
        const locale = getCampaignLocale(campaignId);
        const sessionNum = getExplicitSessionNumber(sessionId) || "?";
        const startTime = getSessionStartTime(sessionId);
        const travels = getSessionTravelLog(sessionId);
        const npcs = getSessionEncounteredNPCs(sessionId);

        // 🆕 Report diagnostico audio (sync/rumore per traccia) da allegare in JSON
        let audioDiagPath: string | null = null;
        try {
            audioDiagPath = buildSessionDiagnosticsAttachment(sessionId);
        } catch (e) {
            console.warn(`[Reporter] ⚠️ Diagnostica audio non disponibile per ${sessionId}:`, e);
        }

        const sessionDate = new Date(startTime || Date.now()).toLocaleDateString(dateLocale(locale), {
            weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
        });

        let narrativeText = narrativeBrief;

        // The session's own page, not a signed URL at the bucket.
        //
        // A signed link opened for whoever the mail was forwarded to, and stopped
        // working at all once a table's bucket lived somewhere its players'
        // browsers cannot reach. The page is behind the same login as the rest and
        // streams the recording through the API, so it works wherever the bucket
        // is — and it is where the recording can be played and downloaded.
        let fullMixUrl = "";
        try {
            const guildId = getSessionGuildId(sessionId);
            if (guildId && await sessionMasterExists(sessionId, guildId)) {
                fullMixUrl = `${config.links.appUrl}/guilds/${guildId}/campaigns/${campaignId}/sessions/${sessionId}`;
            }
        } catch (e) {
            console.warn(`[Reporter] ⚠️ Traccia raw non disponibile per ${sessionId}`);
        }

        let downloadLinksHtml = "";
        if (fullMixUrl) {
            downloadLinksHtml = `
            <div style="margin: 20px 0; padding: 15px; background-color: #e8f6f3; border: 1px solid #1abc9c; border-radius: 5px; text-align: center;">
                <p style="margin: 0 0 10px 0; font-weight: bold; color: #16a085;">${t(locale, 'email.downloadTitle')}</p>
                <a href="${fullMixUrl}" style="background-color: #e74c3c; color: white; padding: 12px 24px; text-decoration: none; border-radius: 5px; font-weight: bold; display: inline-block;">
                    ${t(locale, 'email.rawTrack')}
                </a>
                <p style="margin: 10px 0 0 0; font-size: 12px; color: #7f8c8d;">
                    ${t(locale, 'email.linkValidity')}
                </p>
            </div>
            `;
        }

        const htmlContent = `
<div style="font-family: Arial, sans-serif; max-width: 800px; margin: 0 auto; color: #333;">
    <h1 style="color: #d35400;">${t(locale, 'email.title', { campaign: campaign?.name || '—' })}</h1>
    <p style="font-style: italic; margin-bottom: 5px;">${t(locale, 'email.sessionId', { id: sessionId })}</p>
    <p style="font-weight: bold; margin-top: 0;">${t(locale, 'email.date', { date: sessionDate })}</p>
    <p><strong>${t(locale, 'email.sessionNumber', { n: sessionNum })}</strong></p>
    <hr style="border: 1px solid #d35400;">
    
    ${downloadLinksHtml}

    ${narrativeText && narrativeText.length > 10 ? `
    <h2>${t(locale, 'publish.story').replace('### ', '')}</h2>
    <div style="background-color: #fff8e1; padding: 15px; border-radius: 5px; white-space: pre-line; border-left: 4px solid #d35400;">
        ${narrativeText}
    </div>
    ` : ''}

    <h2>${t(locale, 'publish.eventLog').replace('### ', '')}</h2>
        <ul style="margin: 0; padding-left: 20px;">
            ${log && log.length > 0 ? log.map(entry => `<li>${entry}</li>`).join('\n            ') : `<li>${t(locale, 'email.noEvents')}</li>`}
        </ul>
    </div>

    <!-- 🗺️ Missioni (Quests) -->
    ${quests && quests.length > 0 ? `
    <h3>${t(locale, 'publish.questsField')}</h3>
    <div style="background-color: #f4ecf7; padding: 10px; border-radius: 5px; border-left: 4px solid #9b59b6;">
        <ul style="margin: 0; padding-left: 20px;">
            ${quests.map(q => {
            const statusIcon = q.status === 'COMPLETED' ? '✅' : q.status === 'FAILED' ? '❌' : '⚔️';
            return `<li><strong>${statusIcon} ${q.title}</strong>${q.description ? ` - <em>${q.description}</em>` : ''}</li>`;
        }).join('\n')}
        </ul>
    </div>
    ` : ''}

    <!-- 🗺️ Cronologia Luoghi -->
    ${travels && travels.length > 0 ? `
    <h3>${t(locale, 'email.travelField')}</h3>
    <div style="background-color: #e8f8f5; padding: 10px; border-radius: 5px; border-left: 4px solid #1abc9c;">
        <ul style="margin: 0; padding-left: 20px;">
            ${travels.map(entry => `<li><strong>${entry.macro_location || t(locale, 'email.journey')}</strong> - ${entry.micro_location}</li>`).join('\n')}
        </ul>
    </div>
    ` : `
    <h3>${t(locale, 'email.travelField')}</h3>
    <p style="color: #7f8c8d; font-style: italic;">${t(locale, 'email.noTravel')}</p>
    `}

    <!-- 💰 Bilancio Oggetti -->
    ${(loot?.length || 0) + (lootRemoved?.length || 0) > 0 ? `
    <h3>${t(locale, 'publish.lootField')}</h3>
    <div style="background-color: #fcf3cf; padding: 10px; border-radius: 5px; border-left: 4px solid #f1c40f;">
        ${loot?.length ? `<p style="margin: 5px 0;"><strong>${t(locale, 'email.lootAcquired')}</strong></p>
        <ul style="margin: 0 0 10px 0; padding-left: 20px; color: #27ae60;">
            ${loot.map(l => `<li>+ ${l.name}${l.quantity && l.quantity > 1 ? ` (x${l.quantity})` : ''}${l.description ? ` <em style="color: #555; font-size: 0.9em;">— ${l.description}</em>` : ''}</li>`).join('\n')}
        </ul>` : ''}

        ${lootRemoved?.length ? `<p style="margin: 5px 0;"><strong>${t(locale, 'email.lootLost')}</strong></p>
        <ul style="margin: 0; padding-left: 20px; color: #c0392b;">
            ${lootRemoved.map(l => `<li>- ${l.name}${l.quantity && l.quantity > 1 ? ` (x${l.quantity})` : ''}${l.description ? ` <em style="color: #555; font-size: 0.9em;">— ${l.description}</em>` : ''}</li>`).join('\n')}
        </ul>` : ''}
    </div>
    ` : ''}

    <!-- 👥 NPC Incontrati -->
    ${npcs && npcs.length > 0 ? `
    <h3>${t(locale, 'publish.npcsField')}</h3>
    <table style="width: 100%; border-collapse: collapse; margin-top: 10px;">
        <tr style="background-color: #ecf0f1;">
            <th style="padding: 8px; border: 1px solid #bdc3c7; text-align: left;">${t(locale, 'email.colName')}</th>
            <th style="padding: 8px; border: 1px solid #bdc3c7; text-align: left;">${t(locale, 'email.colRole')}</th>
            <th style="padding: 8px; border: 1px solid #bdc3c7; text-align: left;">${t(locale, 'email.colNotes')}</th>
        </tr>
        ${npcs.map((npc: any) => `
        <tr>
            <td style="padding: 8px; border: 1px solid #bdc3c7;"><strong>${npc.name}</strong></td>
            <td style="padding: 8px; border: 1px solid #bdc3c7;">${npc.role || '-'}</td>
            <td style="padding: 8px; border: 1px solid #bdc3c7;">
                ${npc.status === 'DEAD' ? `💀 ${eventTypeLabel(locale, 'DEAD')} ` : ''}${npc.description || ''}
            </td>
        </tr>
        `).join('\n')}
    </table>
    ` : ''}

    <!-- 👹 Bestiario -->
    ${monsters && monsters.length > 0 ? `
    <h3>${t(locale, 'publish.monstersField')}</h3>
    <table style="width: 100%; border-collapse: collapse; margin-top: 10px;">
        <tr style="background-color: #fadbd8;">
            <th style="padding: 8px; border: 1px solid #e6b0aa; text-align: left;">${t(locale, 'email.colCreature')}</th>
            <th style="padding: 8px; border: 1px solid #e6b0aa; text-align: left;">${t(locale, 'email.colState')}</th>
        </tr>
        ${monsters.map(m => `
        <tr>
            <td style="padding: 8px; border: 1px solid #e6b0aa;"><strong>${m.name}</strong></td>
            <td style="padding: 8px; border: 1px solid #e6b0aa;">${m.status}</td>
        </tr>
        `).join('\n')}
    </table>
    ` : `
    <h3>${t(locale, 'publish.monstersField')}</h3>
    <p style="color: #7f8c8d; font-style: italic;">${t(locale, 'email.noMonsters')}</p>
    `}

    <!-- 🏅 Cambi di Reputazione -->
    ${(() => {
        const repUpdates = factionUpdates?.filter(f => f.reputation_change);
        if (!repUpdates || repUpdates.length === 0) return '';
        return `
    <h3>${t(locale, 'publish.reputationField')}</h3>
    <div style="background-color: #eaf4fb; padding: 10px; border-radius: 5px; border-left: 4px solid #2980b9;">
        <table style="width: 100%; border-collapse: collapse; margin-top: 5px;">
            <tr style="background-color: #d6eaf8;">
                <th style="padding: 8px; border: 1px solid #aed6f1; text-align: left;">${t(locale, 'email.colFaction')}</th>
                <th style="padding: 8px; border: 1px solid #aed6f1; text-align: center;">${t(locale, 'email.colChange')}</th>
                <th style="padding: 8px; border: 1px solid #aed6f1; text-align: left;">${t(locale, 'email.colReason')}</th>
            </tr>
            ${repUpdates.map(f => {
                const val = f.reputation_change!.value;
                const sign = val >= 0 ? '+' : '';
                const color = val > 0 ? '#27ae60' : val < 0 ? '#c0392b' : '#7f8c8d';
                const arrow = val > 0 ? '⬆️' : val < 0 ? '⬇️' : '➡️';
                return `
            <tr>
                <td style="padding: 8px; border: 1px solid #aed6f1;"><strong>${f.name}</strong></td>
                <td style="padding: 8px; border: 1px solid #aed6f1; text-align: center; color: ${color}; font-weight: bold;">${arrow} ${sign}${val}</td>
                <td style="padding: 8px; border: 1px solid #aed6f1; font-style: italic;">${f.reputation_change!.reason}</td>
            </tr>`;
            }).join('\n')}
        </table>
    </div>
    `;
    })()}

    <!-- 🧬 Crescita Personaggi -->
    ${characterGrowth && characterGrowth.length > 0 ? `
    <h3>${t(locale, 'publish.growthField')}</h3>
    <div style="background-color: #f4f6f7; padding: 10px; border-radius: 5px; border-left: 4px solid #7f8c8d;">
        <table style="width: 100%; border-collapse: collapse; margin-top: 5px;">
            <tr style="background-color: #eaecee;">
                <th style="padding: 8px; border: 1px solid #d5d8dc; text-align: left;">${t(locale, 'email.colCharacter')}</th>
                <th style="padding: 8px; border: 1px solid #d5d8dc; text-align: left;">${t(locale, 'email.colType')}</th>
                <th style="padding: 8px; border: 1px solid #d5d8dc; text-align: left;">${t(locale, 'email.colEvent')}</th>
            </tr>
            ${characterGrowth.map(g => {
                return `
            <tr>
                <td style="padding: 8px; border: 1px solid #d5d8dc;"><strong>${g.name}</strong></td>
                <td style="padding: 8px; border: 1px solid #d5d8dc;">${eventTypeLabel(locale, g.type)}</td>
                <td style="padding: 8px; border: 1px solid #d5d8dc; font-style: italic;">${g.event}</td>
            </tr>`;
            }).join('\n')}
        </table>
    </div>
    ` : ''}

    <!-- ⚖️ Allineamento Party -->
    ${partyAlignmentChange ? (() => {
        const moralVal = partyAlignmentChange.moral_impact ?? 0;
        const ethicalVal = partyAlignmentChange.ethical_impact ?? 0;
        const moralSign = moralVal >= 0 ? '+' : '';
        const ethicalSign = ethicalVal >= 0 ? '+' : '';
        const moralColor = moralVal > 0 ? '#27ae60' : moralVal < 0 ? '#c0392b' : '#7f8c8d';
        const ethicalColor = ethicalVal > 0 ? '#27ae60' : ethicalVal < 0 ? '#c0392b' : '#7f8c8d';
        return `
    <h3>${t(locale, 'publish.alignmentField')}</h3>
    <div style="background-color: #fdfefe; padding: 10px; border-radius: 5px; border-left: 4px solid #95a5a6; display: flex; gap: 20px; align-items: flex-start;">
        <div style="display: inline-block; margin-right: 30px;">
            <span style="font-size: 13px; color: #7f8c8d;">${t(locale, 'publish.alignmentMoral')}</span><br>
            <strong style="font-size: 20px; color: ${moralColor};">${moralSign}${moralVal}</strong>
        </div>
        <div style="display: inline-block; margin-right: 30px;">
            <span style="font-size: 13px; color: #7f8c8d;">${t(locale, 'publish.alignmentEthical')}</span><br>
            <strong style="font-size: 20px; color: ${ethicalColor};">${ethicalSign}${ethicalVal}</strong>
        </div>
        <div style="display: inline-block; font-style: italic; color: #555; margin-top: 4px;">${partyAlignmentChange.reason}</div>
    </div>
    `;
    })() : ''}

    <!-- 🗡️ Artefatti -->
    ${(() => {
        const artifactRows: string[] = [];
        if (artifacts && artifacts.length > 0) {
            artifacts.forEach(a => {
                artifactRows.push(`<tr><td style="padding:8px;border:1px solid #d5d8dc;"><strong>${a.name}</strong></td><td style="padding:8px;border:1px solid #d5d8dc;">${a.status ? eventTypeLabel(locale, a.status) : '—'}</td><td style="padding:8px;border:1px solid #d5d8dc;font-style:italic;">${a.description || '—'}</td></tr>`);
            });
        }
        if (artifactEvents && artifactEvents.length > 0) {
            artifactEvents.forEach(e => {
                artifactRows.push(`<tr><td style="padding:8px;border:1px solid #d5d8dc;"><strong>${e.name}</strong></td><td style="padding:8px;border:1px solid #d5d8dc;">${eventTypeLabel(locale, e.type)}</td><td style="padding:8px;border:1px solid #d5d8dc;font-style:italic;">${e.event}</td></tr>`);
            });
        }
        if (artifactRows.length === 0) return '';
        return `
    <h3>${t(locale, 'publish.artifactsField')}</h3>
    <div style="background-color: #f5eef8; padding: 10px; border-radius: 5px; border-left: 4px solid #8e44ad;">
        <table style="width: 100%; border-collapse: collapse; margin-top: 5px;">
            <tr style="background-color: #e8daef;">
                <th style="padding: 8px; border: 1px solid #d2b4de; text-align: left;">${t(locale, 'email.colArtifact')}</th>
                <th style="padding: 8px; border: 1px solid #d2b4de; text-align: left;">${t(locale, 'email.colTypeState')}</th>
                <th style="padding: 8px; border: 1px solid #d2b4de; text-align: left;">${t(locale, 'email.colDetail')}</th>
            </tr>
            ${artifactRows.join('\n')}
        </table>
    </div>
    `;
    })()}

    <!-- 📎 Allegati -->
    <h3>${t(locale, 'email.attachments')}</h3>
    <ul style="color: #7f8c8d;">
        <li><strong>${t(locale, 'email.attachCleaned')}</strong> ${t(locale, 'email.attachCleanedDesc')}</li>
        <li><strong>${t(locale, 'email.attachRaw')}</strong> ${t(locale, 'email.attachRawDesc')}</li>
        <li><strong>${t(locale, 'email.attachNarrative')}</strong> ${t(locale, 'email.attachNarrativeDesc')}</li>
        ${audioDiagPath ? `<li><strong>${t(locale, 'email.attachDiagnostics')}</strong> ${t(locale, 'email.attachDiagnosticsDesc')}</li>` : ''}
    </ul>
    
    <hr style="border: 0; border-top: 1px solid #eee; margin-top: 30px;">
    <p style="font-size: 11px; color: #95a5a6; text-align: center;">${t(locale, 'email.footer')}</p>
</div>
        `;

        // Note: I truncated the HTML generation in this write for brevity, relying on the fact that 
        // the core logic is what matters. In a real-world scenario I'd copy the full HTML generation.
        // For now, let's assume the HTML structure is sufficient or I will fill it fully if needed.
        // Re-adding the critical parts to match original functionality.

        // ... (Full HTML construction would go here) ...

        // Attachments logic
        const attachments = [];
        if (filePaths) {
            if (fs.existsSync(filePaths.cleaned)) attachments.push({ path: filePaths.cleaned });
            if (filePaths.raw && fs.existsSync(filePaths.raw)) attachments.push({ path: filePaths.raw });
            if (filePaths.summary && fs.existsSync(filePaths.summary)) attachments.push({ path: filePaths.summary });
        }
        if (audioDiagPath && fs.existsSync(audioDiagPath)) attachments.push({ path: audioDiagPath });

        const guildId = getSessionGuildId(sessionId);
        const recipients = getRecipients('SESSION_REPORT_RECIPIENT', guildId, sessionId, campaignId);
        const sent = await sendEmail(
            recipients,
            t(locale, 'email.subject', { n: sessionNum, campaign: campaign?.name || '—' }),
            t(locale, 'email.plainBody'),
            htmlContent,
            attachments
        );

        // Cleanup (the aggregate JSON can be regenerated from the source JSONL, which stays as archive)
        if (filePaths) {
            try {
                if (fs.existsSync(filePaths.cleaned)) fs.unlinkSync(filePaths.cleaned);
                if (filePaths.raw && fs.existsSync(filePaths.raw)) fs.unlinkSync(filePaths.raw);
                if (filePaths.summary && fs.existsSync(filePaths.summary)) fs.unlinkSync(filePaths.summary);
            } catch (e) { }
        }
        try {
            if (audioDiagPath && fs.existsSync(audioDiagPath)) fs.unlinkSync(audioDiagPath);
        } catch (e) { }

        return { archived: true, email: sent ? 'sent' : 'skipped' };

    } catch (e) {
        console.error(`[Reporter] ❌ Errore invio recap sessione:`, e);
        return { archived: true, email: 'failed' };
    }
}

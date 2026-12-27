import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { AuthenticatedRequest } from '../auth/types';
import { db } from '../../db/client';
import { factionRepository } from '../../db/repositories/FactionRepository';
import { aiJobRepository, ActiveJobExistsError, type AiJobRow } from '../../db/repositories/AiJobRepository';
import { aiJobEvents } from '../../services/aiJobs/events';
import { AiJobFailure, type AiJobHandler, type AiJobOutcome } from '../../services/aiJobs/types';
import { getAnalystClient } from '../../bard/config';
import { scopeForCampaign } from '../../bard/ai/scope';
import { runAgent } from '../../bard/agent/runtime';
import { FACTION_ROLES_BY_TYPE, setFactionMember } from './factionMembers';
import { QuestAuditService } from './questAudit.service';
import type { AffiliationEntityType, AffiliationRole } from '../../db/types';

export type EvidenceFragment = { id: number; session_id: string | null; content: string };
export type FactionRebuildSuggestion = {
    id: number; campaign_id: number; faction_id: number; kind: 'MEMBER' | 'REPUTATION';
    entity_type: AffiliationEntityType | null; entity_short_id: string | null;
    entity_name: string | null; role: string | null; session_id: string | null;
    reputation_change: number | null; reason: string | null; fragment_id: number;
    quote: string; status: 'PENDING' | 'APPLIED' | 'DISMISSED';
    created_at: number; resolved_at: number | null;
};

/** An entity adapter supplies evidence and writes one reviewed proposal. */
export interface HistoricalRebuildAdapter<TSuggestion> extends AiJobHandler {
    prepare(campaignId: number, shortId: string): { prompt: string; fragments: EvidenceFragment[] };
    enqueue(request: AuthenticatedRequest, shortId: string): string;
    list(campaignId: number, shortId: string): TSuggestion[];
    resolve(campaignId: number, shortId: string, id: number, action: 'apply' | 'dismiss'): TSuggestion;
}

const OUTPUT_SCHEMA = {
    type: 'object', properties: { proposals: { type: 'array', items: {
        type: 'object', properties: {
            kind: { type: 'string', enum: ['MEMBER', 'REPUTATION'] },
            entity_type: { type: 'string' }, entity_short_id: { type: 'string' },
            role: { type: 'string' }, session_id: { type: 'string' },
            reputation_change: { type: 'integer' }, reason: { type: 'string' },
            fragment_id: { type: 'integer' }, quote: { type: 'string' },
        }, required: ['kind', 'entity_type', 'entity_short_id', 'role', 'session_id',
            'reputation_change', 'reason', 'fragment_id', 'quote'], additionalProperties: false,
    } } }, required: ['proposals'], additionalProperties: false,
};

/** Exact fragment text is the trust boundary for every proposed write. */
export function hasFragmentCitation(quote: unknown, content: string | null | undefined): quote is string {
    return typeof quote === 'string' && quote.trim().length > 0
        && typeof content === 'string' && content.includes(quote.trim());
}

function source(campaignId: number, factionId: number, factionName: string) {
    const fragments = db.prepare(`SELECT id, session_id, content FROM knowledge_fragments
        WHERE campaign_id = ? AND (instr(lower(content), lower(?)) > 0
            OR instr(',' || replace(COALESCE(associated_entity_ids, ''), ' ', '') || ',', ',' || ? || ',') > 0)
        ORDER BY id DESC LIMIT 400`).all(campaignId, factionName, `faction:${factionId}`) as EvidenceFragment[];
    const sheets = [
        ...db.prepare(`SELECT 'npc' kind, short_id id, name, description FROM npc_dossier WHERE campaign_id = ? AND short_id IS NOT NULL`).all(campaignId),
        ...db.prepare(`SELECT 'pc' kind, short_id id, character_name name, description FROM characters WHERE campaign_id = ? AND short_id IS NOT NULL`).all(campaignId),
        ...db.prepare(`SELECT 'location' kind, short_id id, macro_location || ' | ' || micro_location name, description FROM location_atlas WHERE campaign_id = ? AND short_id IS NOT NULL`).all(campaignId),
    ];
    const events = [
        ...db.prepare(`SELECT 'npc' kind, npc_name name, session_id, description FROM npc_history WHERE campaign_id = ? AND (faction_id = ? OR instr(lower(description), lower(?)) > 0) ORDER BY id DESC LIMIT 150`).all(campaignId, factionId, factionName),
        ...db.prepare(`SELECT 'pc' kind, character_name name, session_id, description FROM character_history WHERE campaign_id = ? AND (faction_id = ? OR instr(lower(description), lower(?)) > 0) ORDER BY id DESC LIMIT 150`).all(campaignId, factionId, factionName),
        ...db.prepare(`SELECT 'faction' kind, faction_name name, session_id, description FROM faction_history WHERE campaign_id = ? AND entity_id = ? ORDER BY id DESC LIMIT 150`).all(campaignId, factionId),
        ...db.prepare(`SELECT 'location' kind, micro_location name, session_id, reason description FROM location_history WHERE campaign_id = ? AND instr(lower(COALESCE(reason, '')), lower(?)) > 0 ORDER BY id DESC LIMIT 150`).all(campaignId, factionName),
        ...db.prepare(`SELECT 'location' kind, a.micro_location name, h.session_id, h.description
            FROM atlas_history h JOIN location_atlas a ON a.id = h.location_id
            LEFT JOIN faction_affiliations fa ON fa.entity_type = 'location' AND fa.entity_id = a.id
              AND fa.faction_id = ? AND fa.is_active = 1
            WHERE h.campaign_id = ? AND (fa.id IS NOT NULL OR instr(lower(h.description), lower(?)) > 0)
            ORDER BY h.id DESC LIMIT 150`).all(factionId, campaignId, factionName),
    ];
    const memberships = factionRepository.listFactionMembersDetailed(factionId);
    const sessions = db.prepare('SELECT session_id, session_number, title FROM sessions WHERE campaign_id = ? ORDER BY session_number').all(campaignId);
    // Keep both the quoteable material and its estimate bounded by the same bytes.
    const selected: EvidenceFragment[] = [];
    let remaining = 110_000;
    for (const fragment of fragments) {
        if (remaining < 500) break;
        selected.push({ ...fragment, content: fragment.content.slice(0, Math.min(remaining, 5000)) });
        remaining -= selected[selected.length - 1].content.length;
    }
    return {
        fragments: selected,
        prompt: `Reconstruct only review proposals for faction ${factionName} (#${factionId}).
Read the fragments, sheets, member events and session chronology. Do not alter data.
Suggest people and places to associate with a canonical role (npc/pc: LEADER,MEMBER,ALLY,ENEMY,PRISONER; location: HQ,PRESENCE,CONTROLLED,HOSTILE).
Suggest at most one party reputation change per session, integer -5..5 excluding zero. Do not propose existing memberships or already recorded reputation changes.
Every proposal MUST cite an exact nonempty substring of one FRAGMENT with its numeric fragment_id. For reputation, use that fragment's session_id. If there is no fragment quote, omit the proposal. No inferred or paraphrased quote.
For MEMBER leave session_id empty and reputation_change 0. For REPUTATION leave member fields empty. Return JSON only.
SESSIONS ${JSON.stringify(sessions)}
CURRENT MEMBERS ${JSON.stringify(memberships)}
SHEETS ${JSON.stringify(sheets).slice(0, 45_000)}
MEMBER EVENTS ${JSON.stringify(events).slice(0, 35_000)}
FRAGMENTS ${JSON.stringify(selected)}`,
    };
}

/** Paid work creates proposals only; accepting them is a separate write request. */
@Injectable()
export class FactionRebuildService implements HistoricalRebuildAdapter<FactionRebuildSuggestion> {
    constructor(private readonly questAudits: QuestAuditService) {}

    prepare(campaignId: number, shortId: string) {
        const faction = factionRepository.getFactionByShortId(campaignId, shortId);
        if (!faction) throw new NotFoundException('Faction not found');
        return { faction, ...source(campaignId, faction.id, faction.name) };
    }

    enqueue(request: AuthenticatedRequest, shortId: string): string {
        const { faction, fragments } = this.prepare(request.campaignId!, shortId);
        if (fragments.length === 0) throw new BadRequestException('No cited fragments for this faction');
        try {
            const job = aiJobRepository.enqueue({ campaignId: request.campaignId!, kind: 'faction-rebuild',
                targetType: 'campaign', targetKey: `faction:${shortId}`, targetLabel: faction.name,
                requestedBy: request.webSession.discordUserId, params: { factionId: faction.id } });
            aiJobEvents.emitEnqueued();
            return job.id;
        } catch (error) {
            if (error instanceof ActiveJobExistsError) throw new ConflictException('Faction rebuild already running');
            throw error;
        }
    }

    async run(job: AiJobRow): Promise<AiJobOutcome> {
        const factionId = Number((JSON.parse(job.params_json) as { factionId: number }).factionId);
        const faction = factionRepository.getFactionById(factionId);
        if (!faction || faction.campaign_id !== job.campaign_id) return { status: 'succeeded', summary: { suggestions: 0 } };
        const { prompt, fragments } = source(job.campaign_id, faction.id, faction.name);
        if (fragments.length === 0) return { status: 'succeeded', summary: { suggestions: 0 } };
        const route = await getAnalystClient(scopeForCampaign(job.campaign_id));
        const result = await runAgent({ name: 'Analista:faction-rebuild', ...route,
            tools: [], maxTurns: 2, jsonMode: true, outputSchema: OUTPUT_SCHEMA,
            systemPrompt: 'Audit D&D faction history conservatively. Use only direct fragment quotes.',
            userPrompt: prompt });
        // Charge is recorded before proposals are parsed or stored, so a failed
        // persistence step never makes the already paid call look free.
        await this.questAudits.recordSpend(job, job.campaign_id,
            { provider: route.provider, model: route.model, tokens: result.usage }, 'faction-history-rebuild');
        if (!Array.isArray(result.output?.proposals)) {
            throw new AiJobFailure('internal', 'Faction audit returned no valid proposal list');
        }
        const proposals = result.output.proposals;
        let count = 0;
        for (const proposal of proposals) {
            if (this.storeProposal(job.campaign_id, faction.id, proposal)) count++;
        }
        return { status: 'succeeded', summary: { suggestions: count } };
    }

    private storeProposal(campaignId: number, factionId: number, raw: any): boolean {
        const quote = typeof raw?.quote === 'string' ? raw.quote.trim() : '';
        const fragmentId = Number(raw?.fragment_id);
        const fragment = Number.isInteger(fragmentId) ? db.prepare(`SELECT session_id, content FROM knowledge_fragments WHERE id = ? AND campaign_id = ?`).get(fragmentId, campaignId) as EvidenceFragment | undefined : undefined;
        if (!fragment || !hasFragmentCitation(quote, fragment.content)) return false;
        const kind = raw.kind;
        let entityType: AffiliationEntityType | null = null;
        let shortId: string | null = null;
        let role: string | null = null;
        let sessionId: string | null = null;
        let change: number | null = null;
        let name: string | null = null;
        if (kind === 'MEMBER') {
            entityType = raw.entity_type;
            shortId = String(raw.entity_short_id || '').trim();
            role = raw.role;
            if (!entityType || !FACTION_ROLES_BY_TYPE[entityType]?.includes(role as AffiliationRole) || !shortId) return false;
            const table = entityType === 'npc' ? 'npc_dossier' : entityType === 'pc' ? 'characters' : 'location_atlas';
            const row = db.prepare(`SELECT id, ${entityType === 'npc' ? 'name' : entityType === 'pc' ? 'character_name' : "macro_location || ' | ' || micro_location"} name FROM ${table} WHERE campaign_id = ? AND short_id = ?`).get(campaignId, shortId) as { id: number; name: string } | undefined;
            if (!row) return false;
            name = row.name;
            if (db.prepare(`SELECT 1 FROM faction_affiliations WHERE faction_id = ? AND entity_type = ? AND entity_id = ? AND is_active = 1`).get(factionId, entityType, row.id)) return false;
        } else if (kind === 'REPUTATION') {
            sessionId = String(raw.session_id || '').trim();
            change = Number(raw.reputation_change);
            if (!sessionId || sessionId !== fragment.session_id || !Number.isInteger(change) || change === 0 || Math.abs(change) > 5) return false;
            if (!db.prepare('SELECT 1 FROM sessions WHERE session_id = ? AND campaign_id = ?').get(sessionId, campaignId)) return false;
            const faction = factionRepository.getFactionById(factionId);
            if (!faction || faction.is_party) return false;
            if (db.prepare(`SELECT 1 FROM faction_history WHERE campaign_id = ? AND session_id = ? AND event_type = 'REPUTATION_CHANGE' AND entity_id = ?`).get(campaignId, sessionId, factionId)) return false;
        } else return false;
        const exists = db.prepare(`SELECT 1 FROM faction_rebuild_suggestions WHERE campaign_id = ? AND faction_id = ? AND kind = ? AND COALESCE(entity_type, '') = ? AND COALESCE(entity_short_id, '') = ? AND COALESCE(session_id, '') = ?`).get(campaignId, factionId, kind, entityType ?? '', shortId ?? '', sessionId ?? '');
        if (exists) return false;
        db.prepare(`INSERT INTO faction_rebuild_suggestions (campaign_id, faction_id, kind, entity_type, entity_short_id, entity_name, role, session_id, reputation_change, reason, fragment_id, quote, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(campaignId, factionId, kind, entityType, shortId, name, role, sessionId, change,
            String(raw.reason || '').trim().slice(0, 1000) || null, fragmentId, quote, Date.now());
        return true;
    }

    list(campaignId: number, shortId: string): FactionRebuildSuggestion[] {
        const { faction } = this.prepare(campaignId, shortId);
        return db.prepare(`SELECT * FROM faction_rebuild_suggestions WHERE campaign_id = ? AND faction_id = ? AND status = 'PENDING' ORDER BY id`).all(campaignId, faction.id) as FactionRebuildSuggestion[];
    }

    resolve(campaignId: number, shortId: string, id: number, action: 'apply' | 'dismiss'): FactionRebuildSuggestion {
        const { faction } = this.prepare(campaignId, shortId);
        return db.transaction(() => {
            const suggestion = db.prepare(`SELECT * FROM faction_rebuild_suggestions WHERE id = ? AND campaign_id = ? AND faction_id = ? AND status = 'PENDING'`).get(id, campaignId, faction.id) as FactionRebuildSuggestion | undefined;
            if (!suggestion) throw new NotFoundException('Pending faction suggestion not found');
            if (action === 'apply') {
                if (suggestion.kind === 'MEMBER') {
                    setFactionMember(campaignId, faction, { entityType: suggestion.entity_type, shortId: suggestion.entity_short_id, role: suggestion.role });
                } else {
                    const existing = db.prepare(`SELECT 1 FROM faction_history WHERE campaign_id = ? AND session_id = ? AND event_type = 'REPUTATION_CHANGE' AND entity_id = ?`).get(campaignId, suggestion.session_id, faction.id);
                    if (existing) throw new ConflictException('Reputation change already recorded for this session');
                    factionRepository.addFactionEvent(faction.id, suggestion.session_id,
                        `${suggestion.reason || 'Historical reputation change'} — «${suggestion.quote}»`,
                        'REPUTATION_CHANGE', true, suggestion.reputation_change!);
                    factionRepository.markFactionDirty(faction.id);
                }
            }
            db.prepare(`UPDATE faction_rebuild_suggestions SET status = ?, resolved_at = ? WHERE id = ?`).run(action === 'apply' ? 'APPLIED' : 'DISMISSED', Date.now(), id);
            return db.prepare('SELECT * FROM faction_rebuild_suggestions WHERE id = ?').get(id) as FactionRebuildSuggestion;
        })();
    }
}

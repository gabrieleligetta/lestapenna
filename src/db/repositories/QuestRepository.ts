import { db } from '../client';
import { EntityNameConflictError, clearDirty, findByName, getById, getByShortId, historyOf, markDirty, NO_LIMIT } from './shared';
import {
    normalizeQuestStatus,
    normalizeQuestType,
    Quest,
    QuestStatus,
    QuestType
} from '../types';
import { withShortIdRetry } from '../utils/idGenerator';
import { calculateSimilarity, cleanQuestTitle } from '../utils';
import { knowledgeRepository } from './KnowledgeRepository';

const requireQuestStatus = (value: unknown, fallback?: QuestStatus): QuestStatus => {
    const normalized = normalizeQuestStatus(value);
    if (normalized) return normalized;
    if (fallback) return fallback;
    throw new Error(`Invalid quest status: ${String(value)}`);
};

const requireQuestType = (value: unknown, fallback?: QuestType): QuestType => {
    const normalized = normalizeQuestType(value);
    if (normalized) return normalized;
    if (fallback) return fallback;
    throw new Error(`Invalid quest type: ${String(value)}`);
};

/** The quest's own card: by its ref, by the title in its header for one written before refs. */
const questCard = (quest: Quest) => ({ snapshotSessionId: 'QUEST_UPDATE', entityRef: `quest:${quest.id}`, headerNeedle: `: ${quest.title}]]` });

export const questRepository = {
    /**
     * A quest as a session or a person names it: the open quest it closely matches is updated,
     * or a new one is created. A boundary write — it answers the id the caller carries from here.
     */
    addQuest: (campaignId: number, title: string, sessionId?: string, description?: string, status: string = 'OPEN', type: string = 'MAJOR', isManual: boolean = false, timestamp?: number): number | null => db.transaction((): number | null => {
        // 0. Guard against undefined/null title
        if (!title) {
            console.warn(`[Quest] ⚠️ Tentativo di aggiungere quest senza titolo. Ignoro.`);
            return null;
        }

        // 1. Clean up the title
        const cleanedTitle = cleanQuestTitle(title);
        const canonicalStatus = requireQuestStatus(status, QuestStatus.OPEN);
        const canonicalType = requireQuestType(type, 'MAJOR');

        // 2. Controllo duplicati (Fuzzy)
        const openQuests = questRepository.getOpenQuests(campaignId);
        let existingId: number | null = null;

        for (const q of openQuests) {
            const sim = calculateSimilarity(q.title.toLowerCase(), cleanedTitle.toLowerCase());
            if (sim > 0.85) {
                console.log(`[Quest] ⚠️ Quest simile trovata "${q.title}" (~${Math.round(sim * 100)}%). Aggiorno esistente.`);
                existingId = q.id;
                break;
            }
        }

        if (existingId) {
            // Update existing quest with smart merge
            const current = db.prepare('SELECT description, status FROM quests WHERE id = ?').get(existingId) as { description: string, status: string };

            let finalDesc = current.description;
            if (description && description.trim().length > 0) {
                if (!finalDesc) {
                    finalDesc = description;
                } else if (!finalDesc.includes(description) && !description.includes(finalDesc)) {
                    // Check fuzzy similarity to avoid appending same thing phrased differently? 
                    // For now, simpler check + append if different.
                    // Maybe check if it's just a status update formatted as desc?
                    finalDesc = `${finalDesc}\n\n[Aggiornamento] ${description}`;
                }
            }

            // Determine new status based on precedence
            // Precedence: (COMPLETED | FAILED) > (IN_PROGRESS) > (OPEN)
            // If current is Final, don't revert to active.
            const isFinal = (s: string) =>
                s === QuestStatus.COMPLETED || s === QuestStatus.FAILED;
            const currentStatus = current.status || QuestStatus.OPEN;
            const newStatus = canonicalStatus;

            let finalStatus = currentStatus;

            if (isFinal(newStatus)) {
                finalStatus = newStatus; // Always accept new Final status
            } else if (!isFinal(currentStatus)) {
                // Precedence among non-final: IN_PROGRESS > OPEN
                if (newStatus === QuestStatus.IN_PROGRESS || currentStatus === QuestStatus.OPEN) {
                    finalStatus = newStatus;
                }
            }
            // Else: Current is Final, New is active -> Keep Current (Final)

            db.prepare(`
                UPDATE quests 
                SET description = $description, 
                    status = $status, 
                    last_updated = $timestamp, 
                    rag_sync_needed = 1,
                    is_manual = CASE WHEN $isManual = 1 THEN 1 ELSE is_manual END,
                    manual_description = CASE WHEN $isManual = 1 THEN $description ELSE manual_description END
                WHERE id = $id
            `).run({
                description: finalDesc,
                status: finalStatus,
                timestamp: timestamp || Date.now(),
                id: existingId,
                isManual: isManual ? 1 : 0
            });
            console.log(`[Quest] 🔄 Aggiornata Quest: ${cleanedTitle} (Status: ${currentStatus} -> ${finalStatus})`);
            return existingId;
        } else {
            // Insert new quest
            const insert = db.prepare(`
                INSERT INTO quests (campaign_id, title, session_id, description, status, type, created_at, last_updated, rag_sync_needed, is_manual, short_id, manual_description)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
            `);
            const ts = timestamp || Date.now();
            const manualDesc = isManual ? (description || null) : null;
            // The DB unique index on (campaign_id, lower(short_id)) guarantees
            // uniqueness; retry recovers the rare insert race.
            let id = 0;
            const shortId = withShortIdRetry('quests', sid => {
                id = Number(insert.run(campaignId, cleanedTitle, sessionId || null, description || null, canonicalStatus, canonicalType, ts, ts, isManual ? 1 : 0, sid, manualDesc).lastInsertRowid);
            });
            console.log(`[Quest] 🆕 Nuova Quest (${canonicalType}): ${cleanedTitle} [#${shortId}]`);
            return id;
        }
    }).immediate(),

    createManualQuest: (
        campaignId: number,
        input: { title: string; description?: string | null; status: QuestStatus; type: QuestType; sessionId?: string | null }
    ): Quest => db.transaction((): Quest => {
        const title = cleanQuestTitle(input.title || '').trim();
        if (!title) throw new Error('Quest title is required');
        const status = requireQuestStatus(input.status);
        const type = requireQuestType(input.type);
        if (findByName('quests', campaignId, [title])) throw new Error('A quest with this title already exists');

        const now = Date.now();
        const description = input.description?.trim() || null;
        const insert = db.prepare(`
            INSERT INTO quests (
                campaign_id, title, description, status, type, created_at, last_updated,
                session_id, rag_sync_needed, is_manual, short_id, manual_description
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)
        `);
        // The duplicate-title guard above already threw if a same-name quest
        // exists, so the only unique violation that can escape is a short_id
        // race — recovered by the retry.
        let id = 0;
        withShortIdRetry('quests', sid => {
            const result = insert.run(campaignId, title, description, status, type, now, now, input.sessionId || null, sid, description);
            id = Number(result.lastInsertRowid);
        });
        questRepository.addQuestEvent(
            id,
            input.sessionId || '',
            description || `Quest creata manualmente con stato ${status}.`,
            'CREATED',
            true,
            now
        );
        return db.prepare('SELECT * FROM quests WHERE id = ?').get(id) as Quest;
    }).immediate(),

    getSessionQuests: (sessionId: string): any[] => {
        return db.prepare('SELECT * FROM quests WHERE session_id = ?').all(sessionId);
    },

    updateQuestStatusById: (questId: number, status: string): boolean => {
        const canonicalStatus = requireQuestStatus(status);
        const result = db.prepare(`
            UPDATE quests 
            SET status = ?, last_updated = ?, rag_sync_needed = 1
            WHERE id = ?
        `).run(canonicalStatus, Date.now(), questId);
        return result.changes > 0;
    },

    applyAiStatusByShortId: (
        campaignId: number,
        shortId: string,
        status: QuestStatus,
        sessionId: string,
        description: string,
        timestamp?: number
    ): Quest | null => {
        const quest = questRepository.getQuestByShortId(campaignId, shortId);
        if (!quest) return null;
        const canonicalStatus = requireQuestStatus(status);
        const currentStatus = requireQuestStatus(quest.status, QuestStatus.OPEN);
        const isFinal = (value: QuestStatus) =>
            value === QuestStatus.COMPLETED || value === QuestStatus.FAILED;
        if (isFinal(currentStatus) && canonicalStatus !== currentStatus) return quest;

        const now = timestamp || Date.now();
        db.transaction(() => {
            db.prepare(`
                UPDATE quests
                SET status = ?, last_updated = ?, rag_sync_needed = 1
                WHERE id = ?
            `).run(canonicalStatus, now, quest.id);
            questRepository.addQuestEvent(
                quest.id,
                sessionId,
                description || `Stato aggiornato a ${canonicalStatus}.`,
                canonicalStatus === QuestStatus.COMPLETED
                    ? 'COMPLETED'
                    : canonicalStatus === QuestStatus.FAILED
                        ? 'FAILED'
                        : 'PROGRESS',
                false,
                now
            );
        })();
        return db.prepare('SELECT * FROM quests WHERE id = ?').get(quest.id) as Quest;
    },

    /**
     * The audit looked, found the quest alive and unchanged, and said why.
     *
     * A NO_CHANGE decision used to write nothing at all, and that is where the journal of a
     * quest went: from February to July every session left a `quest_history` row, and from the
     * session the lifecycle specialist replaced the legacy path, none did — three evenings of
     * play inside one quest, recorded nowhere, because "the status is still IN_PROGRESS" was
     * read as "nothing happened". The status is not the story.
     *
     * The description is the briefing and stays put; the evening goes in the history, which is
     * what the RAG card is built from. Idempotent per session, because reprocessing an archived
     * session is routine here and `clearSessionDerivedData` does not clear `quest_history`.
     */
    recordAiProgressByShortId: (
        campaignId: number,
        shortId: string,
        sessionId: string,
        description: string,
        timestamp?: number
    ): boolean => db.transaction((): boolean => {
        const quest = questRepository.getQuestByShortId(campaignId, shortId);
        if (!quest) return false;
        const status = requireQuestStatus(quest.status, QuestStatus.OPEN);
        if (status === QuestStatus.COMPLETED || status === QuestStatus.FAILED) return false;
        const note = String(description || '').trim();
        if (!note) return false;

        const already = db.prepare(`
            SELECT 1 FROM quest_history
            WHERE campaign_id = ? AND session_id = ? AND event_type = 'PROGRESS'
              AND entity_id = ?
        `).get(campaignId, sessionId, quest.id);
        if (already) return false;

        const now = timestamp || Date.now();
        db.transaction(() => {
            questRepository.addQuestEvent(quest.id, sessionId, note, 'PROGRESS', false, now);
            db.prepare('UPDATE quests SET last_updated = ?, rag_sync_needed = 1 WHERE id = ?').run(now, quest.id);
        })();
        return true;
    }).immediate(),

    updateQuestByShortId: (
        campaignId: number,
        shortId: string,
        fields: { title: string; description?: string | null; status: QuestStatus; type: QuestType; sessionId?: string | null }
    ): Quest | null => db.transaction((): Quest | null => {
        const quest = questRepository.getQuestByShortId(campaignId, shortId);
        if (!quest) return null;
        const title = cleanQuestTitle(fields.title || '').trim();
        if (!title) throw new Error('Quest title is required');
        const status = requireQuestStatus(fields.status);
        const type = requireQuestType(fields.type);
        const duplicate = findByName<Quest>('quests', campaignId, [title]);
        if (duplicate && duplicate.id !== quest.id) throw new Error('A quest with this title already exists');

        const now = Date.now();
        const description = fields.description?.trim() || null;
        db.transaction(() => {
            db.prepare(`
                UPDATE quests
                SET title = ?, description = ?, status = ?, type = ?, session_id = COALESCE(?, session_id),
                    last_updated = ?, rag_sync_needed = 1, is_manual = 1, manual_description = ?
                WHERE id = ?
            `).run(title, description, status, type, fields.sessionId || null, now, description, quest.id);
            db.prepare('UPDATE quest_history SET quest_title = ? WHERE entity_id = ?').run(title, quest.id);
            questRepository.addQuestEvent(
                quest.id,
                fields.sessionId || '',
                description || `Quest aggiornata manualmente con stato ${status}.`,
                'MANUAL_UPDATE',
                true,
                now
            );
            if (title !== quest.title) {
                knowledgeRepository.deleteEntityCards(campaignId, questCard(quest));
            }
        })();
        return db.prepare('SELECT * FROM quests WHERE id = ?').get(quest.id) as Quest;
    }).immediate(),

    deleteQuest: (questId: number): boolean => {
        const quest = db.prepare('SELECT * FROM quests WHERE id = ?').get(questId) as Quest | undefined;
        if (!quest) return false;
        let changes = 0;
        db.transaction(() => {
            knowledgeRepository.deleteEntityCards(quest.campaign_id, questCard(quest));
            db.prepare('DELETE FROM quest_lifecycle_suggestions WHERE campaign_id = ? AND quest_id = ?')
                .run(quest.campaign_id, quest.id);
            db.prepare('DELETE FROM quest_history WHERE entity_id = ?').run(quest.id);
            changes = db.prepare('DELETE FROM quests WHERE id = ?').run(quest.id).changes;
        })();
        return changes > 0;
    },

    getOpenQuests: (campaignId: number, limit: number = NO_LIMIT, offset: number = 0): Quest[] => {
        return db.prepare(`SELECT * FROM quests WHERE campaign_id = ? AND status IN ('OPEN', 'IN_PROGRESS') LIMIT ? OFFSET ?`).all(campaignId, limit, offset) as Quest[];
    },

    countOpenQuests: (campaignId: number): number => {
        const result = db.prepare(`SELECT COUNT(*) as count FROM quests WHERE campaign_id = ? AND status IN ('OPEN', 'IN_PROGRESS')`).get(campaignId) as { count: number };
        return result.count;
    },

    getQuestsByStatus: (campaignId: number, status: string, limit: number = NO_LIMIT, offset: number = 0): Quest[] => {
        const s = status.toUpperCase();
        if (s === 'ALL') {
            return db.prepare('SELECT * FROM quests WHERE campaign_id = ? ORDER BY last_updated DESC LIMIT ? OFFSET ?').all(campaignId, limit, offset) as Quest[];
        }
        if (s === 'ACTIVE' || s === 'APERTE') {
            return questRepository.getOpenQuests(campaignId, limit, offset);
        }
        if (s === 'CLOSED' || s === 'CHIUSE') {
            return db.prepare(`SELECT * FROM quests WHERE campaign_id = ? AND status IN ('COMPLETED', 'FAILED') ORDER BY last_updated DESC LIMIT ? OFFSET ?`).all(campaignId, limit, offset) as Quest[];
        }
        return db.prepare('SELECT * FROM quests WHERE campaign_id = ? AND status = ? ORDER BY last_updated DESC LIMIT ? OFFSET ?').all(campaignId, s, limit, offset) as Quest[];
    },

    countQuestsByStatus: (campaignId: number, status: string): number => {
        const s = status.toUpperCase();
        if (s === 'ALL') {
            const result = db.prepare('SELECT COUNT(*) as count FROM quests WHERE campaign_id = ?').get(campaignId) as { count: number };
            return result.count;
        }
        if (s === 'ACTIVE' || s === 'APERTE') {
            return questRepository.countOpenQuests(campaignId);
        }
        if (s === 'CLOSED' || s === 'CHIUSE') {
            const result = db.prepare(`SELECT COUNT(*) as count FROM quests WHERE campaign_id = ? AND status IN ('COMPLETED', 'FAILED')`).get(campaignId) as { count: number };
            return result.count;
        }
        const result = db.prepare('SELECT COUNT(*) as count FROM quests WHERE campaign_id = ? AND status = ?').get(campaignId, s) as { count: number };
        return result.count;
    },

    listAllQuests: (campaignId: number): Quest[] => {
        return db.prepare('SELECT * FROM quests WHERE campaign_id = ? ORDER BY last_updated DESC').all(campaignId) as Quest[];
    },

    /** Exact, case-insensitive. For what a model wrote or a person typed — never as a key. */
    findQuestByTitle: (campaignId: number, title: string): Quest | null =>
        findByName<Quest>('quests', campaignId, [title]),

    getQuest: (questId: number): Quest | null => getById<Quest>('quests', questId),

    getQuestByShortId: (campaignId: number, shortId: string): Quest | null =>
        getByShortId<Quest>('quests', campaignId, shortId) ?? null,

    /**
     * A new title for the quest, carried by its history through its key. A title another quest
     * already has is refused, never merged: see `EntityNameConflictError`.
     */
    renameQuest: (questId: number, newTitle: string): boolean => {
        const title = newTitle.trim();
        return db.transaction(() => {
            const quest = getById<Quest>('quests', questId);
            if (!quest || !title || quest.title === title) return false;
            const other = findByName<Quest>('quests', quest.campaign_id, [title]);
            if (other && other.id !== questId) throw new EntityNameConflictError('quests', title);
            db.prepare('UPDATE quests SET title = ?, last_updated = ?, rag_sync_needed = 1 WHERE id = ?').run(title, Date.now(), questId);
            db.prepare('UPDATE quest_history SET quest_title = ? WHERE entity_id = ?').run(title, questId);
            console.log(`[Quest] ✏️ Rinominata: ${quest.title} -> ${title}`);
            return true;
        }).immediate();
    },

    /** Folds `sourceId` into `targetId`: the history follows by key, the source goes. */
    mergeQuests: (sourceId: number, targetId: number, mergedDescription?: string): boolean => db.transaction(() => {
        const source = getById<Quest>('quests', sourceId);
        const target = getById<Quest>('quests', targetId);
        if (!source || !target || sourceId === targetId) return false;
        db.prepare('UPDATE quest_history SET entity_id = ?, quest_title = ? WHERE entity_id = ?').run(targetId, target.title, sourceId);
        db.prepare('DELETE FROM quests WHERE id = ?').run(sourceId);
        if (mergedDescription) {
            db.prepare('UPDATE quests SET description = ?, last_updated = ?, rag_sync_needed = 1 WHERE id = ?')
                .run(mergedDescription, Date.now(), targetId);
        }
        console.log(`[Quest] 🔀 Merge: ${source.title} -> ${target.title}`);
        return true;
    }).immediate(),

    addQuestEvent: (questId: number, sessionId: string | null, description: string, type: string, isManual: boolean = false, timestamp?: number) => {
        db.prepare(`
            INSERT INTO quest_history (campaign_id, entity_id, quest_title, session_id, description, event_type, timestamp, is_manual)
            SELECT campaign_id, id, title, ?, ?, ?, ?, ? FROM quests WHERE id = ?
        `).run(sessionId || null, description, type, timestamp || Date.now(), isManual ? 1 : 0, questId);
    },

    getQuestHistory: (questId: number): any[] => historyOf('quests', questId),

    updateQuestDescription: (questId: number, description: string) => {
        // "AND is_manual = 0" is the guarantee, not the convention: every caller of this helper is
        // the AI bio pipeline, and a row the DM wrote by hand must survive regeneration even when a
        // future call site forgets to check first.
        db.prepare(`
            UPDATE quests SET description = ?, rag_sync_needed = 1, last_updated = ? WHERE id = ? AND is_manual = 0
        `).run(description, Date.now(), questId);
    },

    markQuestDirty: (questId: number): void => markDirty('quests', questId),

    getDirtyQuests: (campaignId: number): Quest[] => {
        return db.prepare('SELECT * FROM quests WHERE campaign_id = ? AND rag_sync_needed = 1').all(campaignId) as Quest[];
    },

    clearQuestDirtyFlag: (questId: number): void => clearDirty('quests', questId),
};

/**
 * What happened to the quests, session by session — and the evenings still missing from
 * their journal.
 *
 *   npm run db:backfill-quest-journal                    # dry run: the whole story, writes nothing
 *   npm run db:backfill-quest-journal -- --campaign 2
 *   npm run db:backfill-quest-journal -- --apply
 *
 * **What this repairs.** A NO_CHANGE decision from the quest lifecycle specialist used to
 * write nothing at all, so the journal of a quest stopped the day that specialist replaced
 * the legacy ingestion path: sessions that used to leave a `quest_history` row each stopped
 * leaving one, while the play inside those quests went on. The text was never lost — the
 * model wrote it, at HIGH confidence, and `sessions.analyst_data.quest_lifecycle` kept it.
 * It was simply never read back.
 *
 * So this is a replay, not an invention: every line it writes is a `description` the audit
 * already produced for that session, and the write goes through the same
 * `recordAiProgressByShortId` the live path now uses — same guards, same idempotency. A
 * second run writes nothing.
 *
 * The report covers every session, not only the repairable ones, because the shape of the
 * failure is only visible in the sequence: a column of sessions that each left a row, and
 * then a column that left none.
 */

import { db } from '../db/client';
import { initDatabase } from '../db/schema';
import { questRepository, sessionRepository } from '../db';

const APPLY = process.argv.includes('--apply');
const CAMPAIGN = (() => {
    const i = process.argv.indexOf('--campaign');
    return i >= 0 ? Number.parseInt(process.argv[i + 1], 10) : null;
})();

interface SessionRow {
    session_id: string;
    session_number: number | null;
    campaign_id: number;
    analyst_data: string | null;
    last_generated_at: number | null;
}

interface Decision {
    id?: string;
    title?: string;
    action?: string;
    confidence?: string;
    description?: string;
    evidence?: string;
}

initDatabase();

const sessions = db.prepare(`
    SELECT session_id, session_number, campaign_id, analyst_data, last_generated_at
    FROM sessions
    WHERE analyst_data IS NOT NULL AND length(analyst_data) > 2
      ${CAMPAIGN === null ? '' : 'AND campaign_id = ?'}
    ORDER BY campaign_id, session_number
`).all(...(CAMPAIGN === null ? [] : [CAMPAIGN])) as SessionRow[];

const historyForSession = db.prepare(`
    SELECT event_type, quest_title FROM quest_history
    WHERE campaign_id = ? AND session_id = ?
`);

/** The journal entry the audit produced for that evening, or nothing worth writing. */
function noteOf(decision: Decision): string | null {
    if (decision.action !== 'NO_CHANGE') return null;
    if (decision.confidence !== 'HIGH' || !decision.id) return null;
    const note = String(decision.description || decision.evidence || '').trim();
    return note || null;
}

let repairable = 0;
let written = 0;
let alreadyThere = 0;
let unresolved = 0;

console.log(`${sessions.length} sessioni con un'estrazione salvata${CAMPAIGN === null ? '' : `, campagna ${CAMPAIGN}`}.\n`);

for (const session of sessions) {
    let parsed: any;
    try {
        parsed = JSON.parse(session.analyst_data as string);
    } catch {
        console.log(`#${session.session_number} ${session.session_id}: estrazione illeggibile, salto.`);
        continue;
    }

    const decisions: Decision[] = Array.isArray(parsed?.quest_lifecycle?.decisions)
        ? parsed.quest_lifecycle.decisions
        : [];
    // Before the specialist existed the Analyst's own list was the write path, and its
    // candidates survive in the blob. After it, that same field is overwritten by the
    // lifecycle filter, so an empty list there says nothing about what the Analyst found.
    const legacy: any[] = Array.isArray(parsed?.quests) ? parsed.quests : [];
    const events = historyForSession.all(session.campaign_id, session.session_id) as
        Array<{ event_type: string; quest_title: string }>;

    const header = `camp ${session.campaign_id} #${String(session.session_number ?? '?').padStart(3)}  ${session.session_id.slice(0, 8)}`;
    const lines: string[] = [];

    if (decisions.length === 0 && legacy.length === 0 && events.length === 0) continue;

    for (const decision of decisions) {
        const note = noteOf(decision);
        const label = `${decision.action}/${decision.confidence} ${decision.id || '(nuova)'} «${decision.title || '?'}»`;
        if (!note) {
            lines.push(`  · ${label} — niente da registrare`);
            continue;
        }
        const quest = questRepository.getQuestByShortId(session.campaign_id, decision.id as string);
        if (!quest) {
            lines.push(`  ? ${label} — quest non trovata, non posso attaccare la riga`);
            unresolved += 1;
            continue;
        }
        const already = events.some(e => e.event_type === 'PROGRESS' && e.quest_title.toLowerCase() === quest.title.toLowerCase());
        if (already) {
            lines.push(`  = ${label} — già a giornale`);
            alreadyThere += 1;
            continue;
        }
        repairable += 1;
        lines.push(`  → ${label}\n      ${note.slice(0, 160)}${note.length > 160 ? '…' : ''}`);

        if (APPLY) {
            const when = sessionRepository.getSessionStartTime(session.session_id)
                ?? session.last_generated_at
                ?? Date.now();
            if (questRepository.recordAiProgressByShortId(
                session.campaign_id, decision.id as string, session.session_id, note, when,
            )) written += 1;
        }
    }

    for (const quest of legacy) {
        const title = typeof quest === 'string' ? quest : quest?.title;
        if (title) lines.push(`  · [legacy] candidata dell'Analista «${title}»`);
    }

    const journal = events.length === 0
        ? 'giornale: nessuna riga'
        : `giornale: ${events.map(e => e.event_type).join(', ')}`;

    console.log(`${header}  (${journal})`);
    for (const line of lines) console.log(line);
    console.log('');
}

console.log(
    `${repairable} serate da riportare a giornale, ${alreadyThere} già presenti, ${unresolved} senza una quest a cui attaccarsi.`,
);
console.log(APPLY ? `${written} righe scritte.` : '(dry run — rilancia con --apply per scrivere)');

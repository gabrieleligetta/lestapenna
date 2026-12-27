/**
 * Derives where a session happened and what it is made of, and writes it onto the session.
 *
 * For the archive. New sessions get both from the Analyst, which now reads a marker every
 * twenty turns and says at which minute the party arrived somewhere and at which minute a
 * scene opened (`bard/places`); the sessions recorded before those markers existed have no
 * anchors in their stored `analyst_data`, so their transcript has to be read once, on
 * purpose, by the dedicated pass.
 *
 * Places and scenes are two cuts of the same evening and `--only` keeps them apart: re-cutting
 * an archive into better scenes must not move a single fragment or touch `location_history`.
 *
 * Only places the atlas already has, unless `--allow-new`: nothing here creates atlas
 * entries, so a name that does not snap to one would point at nothing for good.
 *
 * Dry-run unless `--apply`, like `repair-session-locations.ts`: an evening is rewritten
 * only after somebody has read what the rewrite would say.
 *
 *   npm run places:derive -- --session <id>
 *   npm run places:derive -- --campaign 2 [--apply]
 *   npm run places:derive -- --campaign 2 --only scenes --apply
 *   npm run places:derive -- --all --apply
 */

import { db, initDatabase } from '../db';
import { getCampaignLocale } from '../i18n';
import { runWithSessionScope } from '../bard/ai/scope';
import { buildPlacesTurns } from '../bard/places/input';
import { detectSessionSegments } from '../bard/places/detect';
import { applySessionPlaces } from '../bard/places/apply';
import { canonicaliseSegments } from '../bard/places/atlas';

interface SessionRow {
    session_id: string;
    session_number: number | null;
    campaign_id: number;
    title: string | null;
}

function parseArgs(argv: string[]) {
    const flag = (name: string) => {
        const at = argv.indexOf(name);
        return at >= 0 ? argv[at + 1] : undefined;
    };
    const only = flag('--only');
    if (only && only !== 'places' && only !== 'scenes') {
        console.log('--only accetta "places" o "scenes".');
        process.exit(1);
    }
    return {
        sessionId: flag('--session'),
        campaignId: flag('--campaign') ? Number(flag('--campaign')) : undefined,
        all: argv.includes('--all'),
        apply: argv.includes('--apply'),
        only: only as 'places' | 'scenes' | undefined,
        allowNew: argv.includes('--allow-new'),
    };
}

function pickSessions(args: ReturnType<typeof parseArgs>): SessionRow[] {
    if (args.sessionId) {
        return db.prepare('SELECT session_id, session_number, campaign_id, title FROM sessions WHERE session_id = ?')
            .all(args.sessionId) as SessionRow[];
    }
    if (args.campaignId) {
        return db.prepare('SELECT session_id, session_number, campaign_id, title FROM sessions WHERE campaign_id = ? ORDER BY session_number')
            .all(args.campaignId) as SessionRow[];
    }
    if (args.all) {
        return db.prepare('SELECT session_id, session_number, campaign_id, title FROM sessions ORDER BY campaign_id, session_number')
            .all() as SessionRow[];
    }
    return [];
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const sessions = pickSessions(args);

    if (sessions.length === 0) {
        console.log('Usage: --session <id> | --campaign <id> | --all   [--apply]');
        process.exit(1);
    }

    initDatabase();
    const cut = args.only === 'places' ? 'solo luoghi' : args.only === 'scenes' ? 'solo scene' : 'luoghi e scene';
    const names = args.allowNew ? 'nomi nuovi ammessi' : 'solo luoghi dell\'atlante';
    console.log(`${sessions.length} sessioni, ${cut}, ${names}, ${args.apply ? 'APPLY' : 'dry-run'}.\n`);

    /** Names the model reached for that the atlas does not have: for a human to judge. */
    const unmatched: string[] = [];

    for (const session of sessions) {
        const label = `#${session.session_number ?? '?'} ${session.title ?? session.session_id}`;
        const turns = buildPlacesTurns(session.session_id);
        if (turns.length === 0) {
            console.log(`— ${label}: nessuna trascrizione, salto.`);
            continue;
        }

        const first = turns[0];
        const opening = first.macro || first.micro ? { macro: first.macro ?? '', micro: first.micro ?? '' } : null;
        // Inside the session's own scope: the keys and the bill belong to that table,
        // and `requireAiScope` refuses to guess which one when a script forgets.
        const detected = await runWithSessionScope(session.session_id, () => detectSessionSegments(turns, {
            campaignId: session.campaign_id,
            locale: getCampaignLocale(session.campaign_id),
            openingPlace: opening,
        }));

        /*
         * Only places the atlas already has.
         *
         * `canonicaliseSegments` keeps an unmatched name and marks it, because in the live
         * pipeline the Analyst's `location_updates` has just created that atlas entry —
         * `IngestionService` runs it at line 370, before the places at 403. **Nothing
         * creates atlas entries here.** So a name that does not snap would be written onto
         * the fragments and into the history and point at nothing for good: a scene the
         * places page cannot show. Measured on Caelum's campaign 2, that was ten names over
         * 2853 fragments.
         *
         * A dropped arrival is not a dropped stretch of evening: its turns fall to the
         * known place in force before it, which is where the atlas last says they were.
         */
        const canonical = canonicaliseSegments(session.campaign_id, detected.places);
        const unknown = canonical.filter((place) => place.isNew);
        const places = args.allowNew ? canonical : canonical.filter((place) => !place.isNew);

        const result = applySessionPlaces(
            session.session_id,
            session.campaign_id,
            turns,
            { places, scenes: detected.scenes },
            { dryRun: !args.apply, only: args.only },
        );

        console.log(`— ${label}: ${turns.length} battute → ${result.places.length} luoghi, ${result.scenes.length} scene`);
        for (const place of result.places) {
            const when = new Date(place.at).toISOString().slice(11, 16);
            const mark = place.isNew ? ' ⚠ NUOVO (non è nell\'atlante)' : '';
            console.log(`    luogo  ${when}  ${place.macro} | ${place.micro} (${place.turns} battute)${mark}`);
        }
        for (const place of unknown) {
            if (args.allowNew) continue;
            console.log(`    ✗ scartato: ${place.macro} | ${place.micro} — non è nell'atlante`);
            unmatched.push(`#${session.session_number ?? '?'}  ${place.macro} | ${place.micro}`);
        }
        for (const scene of result.scenes) {
            const when = new Date(scene.at).toISOString().slice(11, 16);
            console.log(`    scena  ${when}  ${scene.title} (${scene.turns} battute)`);
        }
    }

    if (unmatched.length > 0) {
        console.log(`\n${unmatched.length} luoghi scartati perché non sono nell'atlante:`);
        for (const line of unmatched) console.log(`  ${line}`);
        console.log('Aggiungili all\'atlante e rilancia, oppure --allow-new per scriverli così come sono.');
    }

    console.log(args.apply ? '\nScritto.' : '\nNiente scritto: rilancia con --apply.');
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});

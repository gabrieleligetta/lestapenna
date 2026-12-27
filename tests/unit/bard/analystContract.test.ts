/**
 * The Analyst's contract, held in three places that must agree: the example in the prompt
 * (what the model is asked for), the output schema (what it is allowed to answer — every
 * object is `additionalProperties: false`), and the fields ingestion reads.
 *
 * They drifted before: ingestion read `artifact.faction_id`, which neither the prompt asked
 * for nor the schema allowed, so the branch could never run. A field in one place and not
 * the others now fails here instead of failing silently in production.
 */
import fs from 'fs';
import path from 'path';
import { ANALYST_OUTPUT_SCHEMA } from '../../../src/bard/agent/outputSchemas';
import { ANALYST_PROMPT } from '../../../src/bard/prompts';

const PROMPT = ANALYST_PROMPT('', '', '', '')
    .split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
const BLOCKS = ANALYST_OUTPUT_SCHEMA.properties as Record<string, { type: string; items?: { properties?: object } }>;

/** The top-level keys of the first object in the prompt's example for `block`. */
function exampleKeys(block: string): string[] | null {
    const start = PROMPT.indexOf(`"${block}": [`);
    if (start < 0) return null;
    const keys: string[] = [];
    let depth = 0;
    let inString = false;
    let token = '';
    for (let i = PROMPT.indexOf('[', start) + 1; i < PROMPT.length; i++) {
        const char = PROMPT[i];
        if (inString) {
            if (char === '\\') { token += PROMPT[++i]; continue; }
            if (char === '"') {
                inString = false;
                if (depth === 1 && /^\s*:/.test(PROMPT.slice(i + 1))) keys.push(token);
            } else token += char;
            continue;
        }
        if (char === '"') { inString = true; token = ''; }
        else if (char === '{') depth++;
        else if (char === '}') { depth--; if (depth === 0) return keys; }
        else if (char === ']' && depth === 0) return keys;
    }
    return keys;
}

const objectBlocks = Object.entries(BLOCKS)
    .filter(([, schema]) => schema.type === 'array' && schema.items?.properties)
    .map(([block, schema]) => [block, Object.keys(schema.items!.properties!)] as const);

/**
 * Allowed by the schema without being asked for, each for a reason written here.
 * Adding a line is a decision; the test exists so nobody makes it by accident.
 */
const ALLOWED_UNASKED: Record<string, string[]> = {
    // Superseded by `scenes`; still accepted so a model that writes it is not rejected.
    travel_sequence: ['title'],
    // Never asked, yet written on 7 of 103 dossier updates in production and applied by
    // ingestion. Asking for it would change what is extracted: a decision of its own.
    npc_dossier_updates: ['alignment_moral', 'alignment_ethical'],
};

describe('the Analyst contract: prompt, schema and ingestion agree', () => {
    it.each(objectBlocks)('%s: the prompt example asks for exactly what the schema allows', (block, allowed) => {
        const asked = exampleKeys(block);
        expect(asked).not.toBeNull();
        const unasked = new Set(ALLOWED_UNASKED[block] ?? []);
        expect([...asked!].sort()).toEqual(allowed.filter((field) => !unasked.has(field)).sort());
    });

    /** Files whose loop variable is one Analyst entry of a known block. */
    const READERS: Array<{ file: string; variable: string; block: string }> = [
        { file: 'src/publisher/services/artifactIngestion.ts', variable: 'artifact', block: 'artifacts' },
        { file: 'src/publisher/services/factionIngestion.ts', variable: 'update', block: 'faction_updates' },
        { file: 'src/publisher/services/factionIngestion.ts', variable: 'affiliation', block: 'faction_affiliations' },
        { file: 'src/publisher/services/IngestionService.ts', variable: 'npcLoc', block: 'npc_locations' },
    ];

    it.each(READERS)('$block: every field $variable.* read in $file is one the schema allows', ({ file, variable, block }) => {
        const source = fs.readFileSync(path.join(__dirname, '../../..', file), 'utf8');
        const read = new Set([...source.matchAll(new RegExp(`\\b${variable}\\.([a-z_]+)`, 'g'))].map((match) => match[1]));
        const allowed = Object.keys(BLOCKS[block].items!.properties!);
        expect([...read].filter((field) => !allowed.includes(field))).toEqual([]);
    });
});

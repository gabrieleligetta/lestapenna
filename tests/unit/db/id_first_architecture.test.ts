/**
 * The id-first rule, held by the source rather than by memory.
 *
 * Inside the code an entity is its row id; a name is resolved once, at a boundary (what a model
 * wrote, what a person typed), through `findByName` or `services/entityResolver.ts`. Two ways
 * back to the old shape are cheap to write and silent at runtime — a repository that matches a
 * name in SQL, a repository function that takes a name where it should take an id — so both
 * are checked here, in the text of the repositories.
 */
import fs from 'fs';
import path from 'path';
import { ENTITY_FAMILIES } from '../../../src/db/entityFamilies';

const REPOSITORIES = path.join(__dirname, '../../../src/db/repositories');
const SRC = path.join(__dirname, '../../../src');
const sources = fs.readdirSync(REPOSITORIES)
    .filter((file) => file.endsWith('.ts') && file !== 'shared.ts')
    .map((file) => ({ file, text: fs.readFileSync(path.join(REPOSITORIES, file), 'utf8') }));

const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : full.endsWith('.ts') ? [full] : [];
});

describe('id-first repositories', () => {
    it('match an entity name in SQL only where a name is what is being looked for', () => {
        // Migrations and repair scripts work on data whose keys are the very thing being built.
        // The rest are the declared exceptions:
        const LEGITIMATE = new Set([
            'db/repositories/shared.ts',   // findByName itself
            'db/utils/aliases.ts',         // an alias candidate is a name: does a row already have it?
            'services/entityRename.ts',    // a row with no key yet has only the old name to go by
            'db/maintenance/idAlignment.ts',                // `name` is sqlite_master's
            'db/schema.ts',                                 // and here
            'db/repositories/ReferencePresetRepository.ts', // a preset is not an entity family
        ]);
        const nameColumns = new Set(Object.values(ENTITY_FAMILIES).flatMap((family) => [
            ...family.nameColumns, ...family.history.nameColumns,
        ]));
        const column = `(?:\\w+\\.)?(?:${[...nameColumns].join('|')})|\\$\\{\\w+\\}`;
        const pattern = new RegExp(
            // `lower(trim(col))` too: the speaker join used it and slipped past the narrower form.
            `lower\\((?:trim\\()?(${column})\\)?\\)\\s*=\\s*lower\\((?!')|\\b(?:WHERE|AND)\\s+(?:${[...nameColumns].join('|')})\\s*=\\s*\\?`, 'g',
        );

        const offenders = walk(SRC)
            // POSIX separators, so the prefixes and LEGITIMATE match on Windows too.
            .map((file) => path.relative(SRC, file).split(path.sep).join('/'))
            .filter((file) => !file.startsWith('scripts/') && !file.startsWith('db/migrations/') && !LEGITIMATE.has(file))
            .flatMap((file) => [...fs.readFileSync(path.join(SRC, file), 'utf8').matchAll(pattern)]
                .map((match) => `${file}: ${match[0]}`));
        expect(offenders).toEqual([]);
    });

    it('do not truncate a read that forgot its limit', () => {
        // A default page size is invisible where it bites: `getOpenQuests(id)` showed the duplicate
        // check 20 quests and `listArtifacts(id)` showed the matcher 20 artifacts.
        const offenders = sources
            .filter(({ file }) => /^(Npc|Location|Faction|Quest|Inventory|Artifact|Bestiary|Character)Repository\.ts$/.test(file))
            .flatMap(({ file, text }) => [...text.matchAll(/limit(?:: number)? = \d+/g)].map((match) => `${file}: ${match[0]}`));
        expect(offenders).toEqual([]);
    });

    it('take a name after the campaign only at a declared boundary', () => {
        // Each of these is where a name legitimately enters: a lookup that answers a row, a
        // write that finds-or-creates and answers the id, or the place the party says it is.
        const BOUNDARIES = new Set([
            'findNpcByName', 'findAtlasEntryByName', 'findFactionByName', 'findQuestByTitle',
            'findInventoryItemByName', 'findArtifactByName', 'findMonsterByName', 'findCharacterByName',
            'createNpc', 'createAtlasEntry', 'createFaction', 'createPartyFaction', 'addQuest', 'addLoot', 'removeLoot',
            'upsertArtifact', 'upsertMonster', 'renamePartyFaction', 'setPartialPartyPosition',
        ]);
        const FAMILY_FILES = new Set([
            'NpcRepository.ts', 'LocationRepository.ts', 'FactionRepository.ts', 'QuestRepository.ts',
            'InventoryRepository.ts', 'ArtifactRepository.ts', 'BestiaryRepository.ts', 'CharacterRepository.ts',
        ]);
        const signature = /^ {4}(\w+): \(\s*campaignId: number,\s*(\w+): string/gm;
        const nameLike = /^(name|newName|title|itemName|characterName|charName|macro|newMacro)$/;

        const offenders = sources
            .filter(({ file }) => FAMILY_FILES.has(file))
            .flatMap(({ file, text }) => [...text.matchAll(signature)]
                .filter(([, fn, param]) => nameLike.test(param) && !BOUNDARIES.has(fn))
                .map(([, fn, param]) => `${file}: ${fn}(campaignId, ${param})`));
        expect(offenders).toEqual([]);
    });
});

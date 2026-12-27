/**
 * The web cannot import the server, so a few capability lists are written twice: once here,
 * once in `web/src/api/types.ts`. Nothing compared them, and that is how merge stayed on
 * three families in the lists long after the API learnt others. This reads the web file as
 * text and holds each copy to its source.
 */
import { readFileSync } from 'fs';
import path from 'path';
import { MERGEABLE_ENTITY_TYPES } from '../../../src/api/campaigns/dto/merge.dto';
import { CRUD_ENTITY_TYPES, EVENT_EDITABLE_TYPES } from '../../../src/services/entityDeletion';

const webTypes = readFileSync(path.join(__dirname, '../../../web/src/api/types.ts'), 'utf8');

/** `export const NAME = [ 'a', ...OTHER, 'b' ] as const;`, spreads resolved from the same file. */
function webList(name: string): string[] {
    const match = webTypes.match(new RegExp(`export const ${name} = \\[([^\\]]*)\\]`));
    if (!match) throw new Error(`${name} not found in web/src/api/types.ts`);
    return match[1].split(',').map((item) => item.trim()).filter(Boolean).flatMap((item) =>
        item.startsWith('...') ? webList(item.slice(3)) : [item.replace(/^['"]|['"]$/g, '')],
    );
}

describe('lists mirrored between the server and the web', () => {
    it.each([
        ['MERGEABLE_ENTITY_TYPES', MERGEABLE_ENTITY_TYPES],
        ['CRUD_ENTITY_TYPES', CRUD_ENTITY_TYPES],
        ['EVENT_EDITABLE_TYPES', EVENT_EDITABLE_TYPES],
    ] as const)('%s says the same on both sides', (name, server) => {
        expect(webList(name)).toEqual([...server]);
    });
});

import { hasFragmentCitation } from '../../../src/api/campaigns/factionRebuild.service';

test('a review proposal needs an exact, nonempty fragment quote', () => {
    const fragment = 'Astrid promise il suo aiuto al gruppo.';
    expect(hasFragmentCitation('promise il suo aiuto', fragment)).toBe(true);
    expect(hasFragmentCitation('  ', fragment)).toBe(false);
    expect(hasFragmentCitation('Astrid tradì il gruppo', fragment)).toBe(false);
    expect(hasFragmentCitation('promise il suo aiuto', null)).toBe(false);
});

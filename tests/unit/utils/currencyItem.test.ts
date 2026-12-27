/**
 * Coins are a quantity wearing an item's name.
 *
 * Production holds `40 mo`, `50 mo` and `600 mo` as three rows: one purse of 690 gold shown as
 * three entries, because the amount lives inside `item_name` and an exact match can never fire.
 * This parser is what turns them back into one name and one number, before reconciliation is asked
 * anything — so no model has to decide whether two piles of gold are "the same item".
 */
import { parseCurrencyItem } from '../../../src/utils/inventoryCategory';

describe('Currency items', () => {
    it('reads the three rows that are actually in production', () => {
        expect(parseCurrencyItem('40 mo')).toEqual({ name: "Monete d'oro", quantity: 40 });
        expect(parseCurrencyItem('50 mo')).toEqual({ name: "Monete d'oro", quantity: 50 });
        expect(parseCurrencyItem('600 mo')).toEqual({ name: "Monete d'oro", quantity: 600 });
    });

    it('covers the other metals, which have simply not dropped yet', () => {
        expect(parseCurrencyItem('12 ma')?.name).toBe("Monete d'argento");
        expect(parseCurrencyItem('5 mr')?.name).toBe('Monete di rame');
        expect(parseCurrencyItem('2 mp')?.name).toBe('Monete di platino');
        expect(parseCurrencyItem('7 me')?.name).toBe('Monete di elettro');
    });

    it('reads the unit spelled out, and both apostrophes', () => {
        expect(parseCurrencyItem("120 monete d'oro")).toEqual({ name: "Monete d'oro", quantity: 120 });
        expect(parseCurrencyItem('120 monete d’oro')).toEqual({ name: "Monete d'oro", quantity: 120 });
        expect(parseCurrencyItem("3 pezzi d'argento")?.name).toBe("Monete d'argento");
    });

    it('reads an English table without being told which language it is', () => {
        // The unit names its own language, so nothing here needs the campaign locale.
        expect(parseCurrencyItem('25 gp')).toEqual({ name: 'Gold pieces', quantity: 25 });
        expect(parseCurrencyItem('25 gold coins')).toEqual({ name: 'Gold pieces', quantity: 25 });
        expect(parseCurrencyItem('9 silver pieces')?.name).toBe('Silver pieces');
        expect(parseCurrencyItem('100 cp')?.name).toBe('Copper pieces');
    });

    it('reads a thousands separator, in either convention', () => {
        // Coins do not come in halves, so stripping separators cannot lose a value.
        expect(parseCurrencyItem('1.200 mo')?.quantity).toBe(1200);
        expect(parseCurrencyItem('1,200 gp')?.quantity).toBe(1200);
        expect(parseCurrencyItem("1'200 mo")?.quantity).toBe(1200);
    });

    it('leaves everything that is not a bare pile of coins alone', () => {
        // These must keep reaching reconciliation untouched: a numbered item is not a quantity.
        for (const name of [
            'Pozione di Cura Maggiore',
            'Corona di spine',
            'Spada +1',
            'Disco laminato in oro',        // gold in the name, but it is one object
            'Mazzo di chiavi',
            'Diamante',                     // worth 120 mo, still a single gem
            'Piccolo portagioie',
            '',
        ]) {
            expect([name, parseCurrencyItem(name)]).toEqual([name, null]);
        }
    });

    it('refuses an amount that is not a positive count', () => {
        expect(parseCurrencyItem('0 mo')).toBeNull();
        expect(parseCurrencyItem('mo')).toBeNull();
        expect(parseCurrencyItem('-5 mo')).toBeNull();
    });
});

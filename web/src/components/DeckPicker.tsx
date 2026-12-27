import { useId } from 'react';
import type { CSSProperties } from 'react';
import type { DeckChoice } from '../api/types';
import { useT } from '../i18n';
import {
    TAROT_BACK_MOTIFS,
    TAROT_GROUNDS,
    TAROT_METALS,
    TarotBack,
    deckFromSeed,
    paletteStyle,
    resolveDeck,
    type TarotMetal,
} from './tarotBacks';
import './DeckPicker.css';

/**
 * Choosing how a deck is printed: its symbol, its ground and its metal.
 *
 * Every group carries «automatic» and it is not a placeholder — it is the state
 * every server starts in and the only way back out of a decision. Which is why
 * nothing here is a `<select>` with an empty first option: the choice a table
 * has *not* made has to look like one of the choices.
 *
 * Each control saves on its own, the way the arcanum next door does. There is
 * nothing to review before committing to a colour, and a Save button under
 * three rows of swatches is one more thing to forget to press.
 */

interface DeckPickerProps {
    /** The server's id: what the site draws from when nothing has been chosen. */
    seed: string;
    choice: DeckChoice;
    disabled?: boolean;
    onChange: (patch: Partial<DeckChoice>) => Promise<unknown>;
}

/** The swatch of one ground, in the metal it would be printed in. */
function groundSwatchStyle(ground: number, metal: TarotMetal): CSSProperties {
    return paletteStyle(ground, metal);
}

export function DeckPicker({ seed, choice, disabled, onChange }: DeckPickerProps) {
    const t = useT();
    const name = useId();
    const shown = resolveDeck(seed, choice);
    const drawn = deckFromSeed(seed);

    /** What «automatic» would give, so the option can show its own consequence. */
    const auto = {
        motif: t.deck.motifs[drawn.motif],
        metal: t.deck.metals[drawn.metal],
    };

    return (
        <div className="deck-picker">
            <div className="deck-picker__preview" aria-hidden="true">
                <span className="guild-deck__stack" style={paletteStyle(shown.ground, shown.metal)}>
                    <span className="guild-deck__card" style={{ '--pile-index': 2 } as CSSProperties} />
                    <span className="guild-deck__card" style={{ '--pile-index': 1 } as CSSProperties} />
                    <span
                        className="guild-deck__card guild-deck__card--top"
                        style={{ '--pile-index': 0 } as CSSProperties}
                    >
                        <TarotBack seed={seed} choice={choice} />
                    </span>
                </span>
            </div>

            <div className="deck-picker__controls">
                <fieldset className="deck-picker__group" disabled={disabled}>
                    <legend>{t.deck.motifLabel}</legend>
                    <div className="deck-picker__options">
                        <label className={`deck-option${choice.motif === null ? ' is-chosen' : ''}`}>
                            <input
                                type="radio"
                                name={`${name}-motif`}
                                checked={choice.motif === null}
                                onChange={() => void onChange({ motif: null })}
                            />
                            <span className="deck-option__label">{t.deck.automatic(auto.motif)}</span>
                        </label>
                        {TAROT_BACK_MOTIFS.map((motif) => (
                            <label
                                key={motif}
                                className={`deck-option${choice.motif === motif ? ' is-chosen' : ''}`}
                            >
                                <input
                                    type="radio"
                                    name={`${name}-motif`}
                                    checked={choice.motif === motif}
                                    onChange={() => void onChange({ motif })}
                                />
                                <span
                                    className="deck-option__back"
                                    style={paletteStyle(shown.ground, shown.metal)}
                                >
                                    <TarotBack seed={seed} choice={{ ...choice, motif }} />
                                </span>
                                <span className="deck-option__label">{t.deck.motifs[motif]}</span>
                            </label>
                        ))}
                    </div>
                </fieldset>

                <fieldset className="deck-picker__group" disabled={disabled}>
                    <legend>{t.deck.groundLabel}</legend>
                    <div className="deck-picker__options">
                        <label className={`deck-option${choice.ground === null ? ' is-chosen' : ''}`}>
                            <input
                                type="radio"
                                name={`${name}-ground`}
                                checked={choice.ground === null}
                                onChange={() => void onChange({ ground: null })}
                            />
                            <span className="deck-option__label">{t.deck.automaticShort}</span>
                        </label>
                        {TAROT_GROUNDS.map((_, ground) => (
                            <label
                                key={ground}
                                className={`deck-option deck-option--swatch${
                                    choice.ground === ground ? ' is-chosen' : ''
                                }`}
                                title={t.deck.grounds[ground]}
                            >
                                <input
                                    type="radio"
                                    name={`${name}-ground`}
                                    checked={choice.ground === ground}
                                    onChange={() => void onChange({ ground })}
                                />
                                <span
                                    className="deck-swatch"
                                    style={groundSwatchStyle(ground, shown.metal)}
                                />
                                <span className="visually-hidden">{t.deck.grounds[ground]}</span>
                            </label>
                        ))}
                    </div>
                </fieldset>

                <fieldset className="deck-picker__group" disabled={disabled}>
                    <legend>{t.deck.metalLabel}</legend>
                    <div className="deck-picker__options">
                        <label className={`deck-option${choice.metal === null ? ' is-chosen' : ''}`}>
                            <input
                                type="radio"
                                name={`${name}-metal`}
                                checked={choice.metal === null}
                                onChange={() => void onChange({ metal: null })}
                            />
                            <span className="deck-option__label">{t.deck.automatic(auto.metal)}</span>
                        </label>
                        {(Object.keys(TAROT_METALS) as TarotMetal[]).map((metal) => (
                            <label
                                key={metal}
                                className={`deck-option${choice.metal === metal ? ' is-chosen' : ''}`}
                            >
                                <input
                                    type="radio"
                                    name={`${name}-metal`}
                                    checked={choice.metal === metal}
                                    onChange={() => void onChange({ metal })}
                                />
                                <span
                                    className="deck-swatch deck-swatch--metal"
                                    style={paletteStyle(shown.ground, metal)}
                                />
                                <span className="deck-option__label">{t.deck.metals[metal]}</span>
                            </label>
                        ))}
                    </div>
                </fieldset>
            </div>
        </div>
    );
}

/**
 * The ground of one campaign's card, on its own.
 *
 * The card of a campaign may be printed on a different colour from the rest of
 * the deck — that is what keeps a shelf from being six of the same card — but
 * its metal and its symbol are the deck's, and are not offered here.
 */
export function CardGroundPicker({
    ground,
    metal,
    disabled,
    onChange,
}: {
    ground: number | null;
    metal: TarotMetal;
    disabled?: boolean;
    onChange: (ground: number | null) => Promise<unknown>;
}) {
    const t = useT();
    const name = useId();

    return (
        <fieldset className="deck-picker__group" disabled={disabled}>
            <legend>{t.deck.groundLabel}</legend>
            <div className="deck-picker__options">
                <label className={`deck-option${ground === null ? ' is-chosen' : ''}`}>
                    <input
                        type="radio"
                        name={name}
                        checked={ground === null}
                        onChange={() => void onChange(null)}
                    />
                    <span className="deck-option__label">{t.deck.automaticShort}</span>
                </label>
                {TAROT_GROUNDS.map((_, value) => (
                    <label
                        key={value}
                        className={`deck-option deck-option--swatch${ground === value ? ' is-chosen' : ''}`}
                        title={t.deck.grounds[value]}
                    >
                        <input
                            type="radio"
                            name={name}
                            checked={ground === value}
                            onChange={() => void onChange(value)}
                        />
                        <span className="deck-swatch" style={paletteStyle(value, metal)} />
                        <span className="visually-hidden">{t.deck.grounds[value]}</span>
                    </label>
                ))}
            </div>
        </fieldset>
    );
}

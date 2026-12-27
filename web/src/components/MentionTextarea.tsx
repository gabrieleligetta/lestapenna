import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MentionKind, MentionOption, PromptMention } from '../api/types';
import { useT } from '../i18n';
import { Icon } from './icons';

/**
 * A description that can point at the campaign's own records.
 *
 * Typing `@` opens the register, exactly as it does in the Discord this bot
 * lives in — which is the whole reason the mechanism needs no explaining to the
 * people who will use it. A visible button opens the same list, for the ones who
 * would never have discovered the keystroke.
 *
 * **Why a textarea with a mirror behind it, rather than a rich editor.** A
 * `<textarea>` has one colour and no spans, so a name inside it cannot be told
 * apart from the words around it; a `contenteditable` can, and brings a decade
 * of selection, paste and undo bugs with it. The mirror is the standard way out:
 * an aria-hidden div under a transparent-text textarea, sharing its box, its
 * font and its wrapping, painting the names — and painting an `@word` nobody
 * picked in a different colour, so «it did not take» is visible while typing
 * rather than after paying.
 *
 * The pointers never live in the text. The text keeps the word; the ids travel
 * beside it, so renaming an NPC afterwards cannot turn a saved request into a
 * request for somebody else.
 */
export function MentionTextarea({
    value,
    onChange,
    mentions,
    onMentionsChange,
    options,
    disabled,
    placeholder,
    rows = 3,
    maxLength,
}: {
    value: string;
    onChange: (value: string) => void;
    mentions: PromptMention[];
    onMentionsChange: (mentions: PromptMention[]) => void;
    options: MentionOption[];
    disabled?: boolean;
    placeholder?: string;
    rows?: number;
    maxLength?: number;
}) {
    const t = useT();
    // Unique per field: two mention textareas on one page must not share an id.
    const listId = useId();
    const input = useRef<HTMLTextAreaElement>(null);
    const mirror = useRef<HTMLDivElement>(null);
    const [picker, setPicker] = useState<{ from: number; term: string } | null>(null);
    const [active, setActive] = useState(0);
    // Where the caret has to end up once React has written the new value.
    // A frame-delayed `setSelectionRange` looked equivalent and was not: a
    // keystroke landing inside that frame is typed at the old caret, so the
    // next word grows out of the middle of the name just inserted.
    const [caretAfterInsert, setCaretAfterInsert] = useState<number | null>(null);

    useLayoutEffect(() => {
        if (caretAfterInsert === null || !input.current) return;
        input.current.focus();
        input.current.setSelectionRange(caretAfterInsert, caretAfterInsert);
        setCaretAfterInsert(null);
    }, [caretAfterInsert, value]);

    // A name deleted from the text is a name no longer meant, and a name that
    // appears in it is one that is — however it got there. Picking from the
    // register is a way of writing a name, not the only one: a prompt pasted
    // back from a chat, or simply typed out, used to travel with no references
    // at all, and nothing said so until the scene came back without them.
    useEffect(() => {
        const still = mentions.filter((mention) => value.includes(`@${mention.display}`));
        const taken = new Set(still.map((mention) => mention.display));
        const added = written(value, options)
            .filter((option) => !taken.has(option.token) && taken.add(option.token))
            .map((option) => ({ kind: option.kind, key: option.key, display: option.token }));
        if (added.length === 0 && still.length === mentions.length) return;
        onMentionsChange([...still, ...added]);
    }, [value, mentions, options, onMentionsChange]);

    const suggestions = useMemo(() => {
        if (!picker) return [];
        const needle = picker.term.toLowerCase();
        return options
            .filter((option) => option.name.toLowerCase().includes(needle)
                || option.token.toLowerCase().includes(needle))
            .slice(0, 8);
    }, [options, picker]);

    useEffect(() => { setActive(0); }, [picker?.term]);

    function openAt(term: string, from: number) {
        setPicker({ from, term });
    }

    function handleChange(next: string, caret: number) {
        onChange(next);
        // The token being typed, if it started with an `@` and has not been
        // ended by a space. Only the current word: an `@` earlier in the
        // sentence is a name already chosen, not a question being asked.
        const before = next.slice(0, caret);
        const at = before.lastIndexOf('@');
        const started = at >= 0 && !/\s/.test(before.slice(at + 1));
        if (started) openAt(before.slice(at + 1), at);
        else setPicker(null);
    }

    function choose(option: MentionOption) {
        const element = input.current;
        if (!element) return;

        const caret = element.selectionStart ?? value.length;
        const from = picker?.from ?? caret;
        // What gets replaced is the `@` and the term the picker was opened on —
        // the one reading of «what the user typed» that is neither a stale DOM
        // caret nor a guess at the text.
        // The caret is a DOM reading and `value` a React prop; when the two
        // disagree by the last letters typed, those letters survive the
        // insertion — «@Tabita ta», reaching the model as a name its own cast
        // block never mentions, in a request already paid for. Reading the word
        // out of the text instead swings the error the other way: `@` typed
        // hard against an existing word swallowed it, and «porge @Kishot con
        // entrambe le mani» was bought as «porge @Kishot  entrambe le mani».
        // The term is captured from `value` at change time, so it lags neither.
        const typed = picker ? picker.term.length + 1 : Math.max(caret - from, 0);
        const inserted = `@${option.token} `;
        const next = `${value.slice(0, from)}${inserted}${value.slice(from + typed)}`;

        onChange(maxLength ? next.slice(0, maxLength) : next);
        if (!mentions.some((mention) => mention.display === option.token)) {
            onMentionsChange([
                ...mentions,
                { kind: option.kind, key: option.key, display: option.token },
            ]);
        }
        setPicker(null);

        setCaretAfterInsert(from + inserted.length);
    }

    function handleKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
        if (!picker || suggestions.length === 0) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setActive((current) => {
                const step = event.key === 'ArrowDown' ? 1 : -1;
                return (current + step + suggestions.length) % suggestions.length;
            });
        } else if (event.key === 'Enter' || event.key === 'Tab') {
            event.preventDefault();
            choose(suggestions[active]);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            setPicker(null);
        }
    }

    const known = useMemo(
        () => new Map(mentions.map((mention) => [mention.display, mention.kind])),
        [mentions],
    );

    return (
        <div className="mention-field">
            <div className="mention-field__box">
                <div className="mention-field__mirror" ref={mirror} aria-hidden="true">
                    {paint(value, known)}
                </div>
                {/*
                  * The textarea owns the list, and says so.
                  *
                  * The suggestions were already a listbox of options with a moving
                  * `aria-selected`, and the keystrokes already worked — but nothing
                  * tied the two together, so a screen reader was never told the list
                  * had appeared or which option the arrows had reached.
                  *
                  * Deliberately without `role="combobox"`, which was tried and
                  * reverted: it replaces the multiline-textbox role on a field where
                  * people write whole sentences, and the ARIA combobox pattern is
                  * written for single-line inputs. A textbox that owns a listbox and
                  * moves `aria-activedescendant` is announced without giving up what
                  * the field is.
                  */}
                <textarea
                    ref={input}
                    className="mention-field__input"
                    value={value}
                    rows={rows}
                    maxLength={maxLength}
                    disabled={disabled}
                    placeholder={placeholder}
                    aria-expanded={Boolean(picker && suggestions.length > 0)}
                    aria-controls={listId}
                    aria-autocomplete="list"
                    aria-activedescendant={picker && suggestions.length > 0
                        ? `${listId}-${active}`
                        : undefined}
                    onKeyDown={handleKeyDown}
                    onScroll={(event) => {
                        if (mirror.current) mirror.current.scrollTop = event.currentTarget.scrollTop;
                    }}
                    onBlur={() => setPicker(null)}
                    onChange={(event) => handleChange(
                        event.currentTarget.value,
                        event.currentTarget.selectionStart ?? event.currentTarget.value.length,
                    )}
                />
            </div>

            <div className="mention-field__actions">
                <button
                    type="button"
                    className="mention-field__trigger"
                    disabled={disabled}
                    onClick={() => {
                        const element = input.current;
                        if (!element) return;
                        const caret = element.selectionStart ?? value.length;
                        onChange(`${value.slice(0, caret)}@${value.slice(caret)}`);
                        setCaretAfterInsert(caret + 1);
                        openAt('', caret);
                    }}
                >
                    <Icon name="plus" /> {t.media.mentionInsert}
                </button>
                <small className="settings-hint">{t.media.mentionHint}</small>
            </div>

            {picker && suggestions.length > 0 && (
                <ul id={listId} className="mention-field__list" role="listbox" aria-label={t.media.mentionInsert}>
                    {suggestions.map((option, index) => (
                        <li key={`${option.kind}:${option.key}`}>
                            <button
                                type="button"
                                id={`${listId}-${index}`}
                                role="option"
                                aria-selected={index === active}
                                className={index === active ? 'is-active' : undefined}
                                // `mousedown`, not `click`: the textarea's blur
                                // would close the list before a click landed.
                                onMouseDown={(event) => { event.preventDefault(); choose(option); }}
                            >
                                <span className={`mention-chip mention-chip--${option.kind}`}>
                                    {t.media.mentionKind[option.kind]}
                                </span>
                                <span className="mention-field__name">{option.name}</span>
                                <code className="mention-field__token">@{option.token}</code>
                                {!option.has_dossier && (
                                    <small className="mention-field__note">{t.media.mentionNeedsAnalysis}</small>
                                )}
                            </button>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}

/**
 * The names the text itself contains.
 *
 * Longest first and only on a word boundary, for the same reason `paint` scans
 * that way: `@Kishot il Vecchio` must not resolve to `@Kishot`, and a `@Remigio`
 * nobody catalogued must not resolve to `@Remi`. Getting either wrong attaches
 * one record's portrait to another record's name, in a request that is paid for.
 */
function written(value: string, options: MentionOption[]): MentionOption[] {
    const byLength = [...options].sort((a, b) => b.token.length - a.token.length);
    const out: MentionOption[] = [];
    let rest = value;

    while (rest.length > 0) {
        const at = rest.indexOf('@');
        if (at < 0) break;
        const after = rest.slice(at + 1);
        const match = byLength.find((option) => after.startsWith(option.token)
            && !/[\p{L}\p{N}_]/u.test(after.charAt(option.token.length)));
        if (match) out.push(match);
        rest = after.slice(match ? match.token.length : 0);
    }
    return out;
}

/**
 * The text again, with the names marked.
 *
 * Longest first, so `@Kishot il Vecchio` is not cut in half by `@Kishot`. What
 * is not in the map is still painted, in the colour that means «this looks like
 * a name and is not one» — the one thing a person needs to see before paying.
 */
function paint(value: string, known: Map<string, MentionKind>): React.ReactNode[] {
    const names = [...known.keys()].sort((a, b) => b.length - a.length);
    const out: React.ReactNode[] = [];
    let rest = value;
    let key = 0;

    while (rest.length > 0) {
        const at = rest.indexOf('@');
        if (at < 0) { out.push(rest); break; }

        if (at > 0) out.push(rest.slice(0, at));
        const after = rest.slice(at + 1);
        const matched = names.find((name) => after.startsWith(name));
        const word = matched ?? (after.match(/^[^\s]*/)?.[0] ?? '');
        const kind = matched ? known.get(matched) : undefined;

        out.push(
            <mark
                key={key++}
                className={`mention-mark${kind ? ` mention-mark--${kind}` : ' mention-mark--unknown'}`}
            >
                {`@${word}`}
            </mark>,
        );
        rest = after.slice(word.length);
    }

    // A trailing newline is not rendered by a div the way it is by a textarea:
    // without this the mirror is one line short whenever the text ends on one.
    out.push('\n');
    return out;
}

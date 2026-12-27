import type { MouseEvent, ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { MEDIA } from '../breakpoints';

export interface Column<T> {
    key: string;
    label: string;
    render?: (row: T) => ReactNode;
    /** The sort key to send to the API. Omitted means the column is not sortable. */
    sortKey?: string;
}

export interface SortState {
    key: string;
    direction: 'asc' | 'desc';
    onSort: (key: string) => void;
    label: string;
    ascendingLabel: string;
    descendingLabel: string;
}

interface Props<T> {
    columns: Array<Column<T>>;
    rows: T[];
    /** Row key, and the detail URL when `href` is given. */
    rowKey: (row: T) => string;
    href?: (row: T) => string;
    /** Prose for each row. Given, the rows are cards at every width: prose has no column to live in. */
    body?: (row: T) => ReactNode;
    caption?: string;
    sort?: SortState;
    /** Optional row selection (e.g. merge flow): when `onToggleSelect` is provided,
     *  a leading checkbox is rendered per row. `selected` is the set of selected row keys. */
    selected?: Set<string>;
    onToggleSelect?: (key: string) => void;
    onToggleSelectAll?: (keys: string[], selected: boolean) => void;
    isRowSelectable?: (row: T) => boolean;
    selectLabel?: string | ((row: T) => string);
    selectAllLabel?: string;
}

/**
 * One table, two shapes.
 *
 * Below 640px it renders as cards rather than a table with horizontal scroll:
 * the columns here are narrative (description, macro_location, title) and
 * sideways-scrolling prose is miserable to read. Above it, a real table inside
 * an overflow wrapper — the wrapper is what keeps a wide table from pushing the
 * whole page sideways.
 *
 * The first cell is a real <Link>, not a row onClick: a click handler cannot be
 * opened in a new tab, copied, or reached by keyboard. The rest of the row only
 * forwards its click to that link.
 */
function followRowLink(event: MouseEvent<HTMLTableRowElement>) {
    // A control in the row answers for itself, and so does a sentence being selected.
    if ((event.target as HTMLElement).closest('a, button, input, label') || window.getSelection()?.toString()) return;
    const { metaKey, ctrlKey, shiftKey } = event;
    event.currentTarget.querySelector('a')?.dispatchEvent(
        new window.MouseEvent('click', { bubbles: true, cancelable: true, metaKey, ctrlKey, shiftKey }),
    );
}

export function DataTable<T>({
    columns,
    rows,
    rowKey,
    href,
    body,
    caption,
    sort,
    selected,
    onToggleSelect,
    onToggleSelectAll,
    isRowSelectable,
    selectLabel,
    selectAllLabel,
}: Props<T>) {
    const isWide = useMediaQuery(MEDIA.sm);
    const selectable = !!onToggleSelect;
    const selectableKeys = rows
        .filter((row) => isRowSelectable?.(row) ?? true)
        .map(rowKey)
        .filter(Boolean);
    const allVisibleSelected = selectableKeys.length > 0 && selectableKeys.every((key) => selected?.has(key));

    function cell(row: T, column: Column<T>): ReactNode {
        return column.render ? column.render(row) : null;
    }

    function checkbox(row: T, key: string) {
        const enabled = isRowSelectable?.(row) ?? true;
        return (
            <input
                type="checkbox"
                className="row-select"
                checked={!!selected?.has(key)}
                disabled={!enabled}
                onChange={() => onToggleSelect?.(key)}
                onClick={(e) => e.stopPropagation()}
                aria-label={typeof selectLabel === 'function' ? selectLabel(row) : (selectLabel ?? key)}
            />
        );
    }

    if (!isWide || body) {
        const sortableColumns = sort ? columns.filter((column) => column.sortKey) : [];
        const directionLabel = sort?.direction === 'desc' ? sort.descendingLabel : sort?.ascendingLabel;
        return (
            <>
            {sort && sortableColumns.length > 0 && (
                <div className="data-card-sort">
                    <label>
                        <span>{sort.label}</span>
                        <select
                            aria-label={sort.label}
                            value={sort.key}
                            onChange={(event) => sort.onSort(event.currentTarget.value)}
                        >
                            <option value="" disabled>{sort.label}</option>
                            {sortableColumns.map((column) => (
                                <option key={column.key} value={column.sortKey}>{column.label}</option>
                            ))}
                        </select>
                    </label>
                    <button
                        type="button"
                        disabled={!sort.key}
                        aria-label={directionLabel}
                        title={directionLabel}
                        onClick={() => sort.key && sort.onSort(sort.key)}
                    >
                        <span aria-hidden="true">{sort.direction === 'asc' ? '↑' : '↓'}</span>
                        {directionLabel}
                    </button>
                </div>
            )}
            <ul className={`data-cards${body ? ' data-cards--grid' : ''}`}>
                {rows.map((row, rowIndex) => {
                    const [first, ...rest] = columns;
                    const title = cell(row, first);
                    const url = href?.(row);
                    const key = rowKey(row);
                    return (
                        <li
                            key={`${key}-${rowIndex}`}
                            className={`data-card${selected?.has(key) ? ' is-selected' : ''}`}
                        >
                            <div className="data-card-title">
                                {selectable && <span className="data-card-select">{checkbox(row, key)}</span>}
                                {url ? <Link to={url}>{title}</Link> : title}
                            </div>
                            {body?.(row) && <p className="data-card-body">{body(row)}</p>}
                            <dl className="data-card-fields">
                                {rest.map((column) => (
                                    <div key={column.key}>
                                        <dt>{column.label}</dt>
                                        <dd>{cell(row, column)}</dd>
                                    </div>
                                ))}
                            </dl>
                        </li>
                    );
                })}
            </ul>
            </>
        );
    }

    return (
        <div className="table-scroll">
            <table className="entity-table">
                {caption && <caption className="visually-hidden">{caption}</caption>}
                <thead>
                    <tr>
                        {selectable && (
                            <th scope="col" className="th-select">
                                {onToggleSelectAll && (
                                    <input
                                        type="checkbox"
                                        className="row-select"
                                        checked={allVisibleSelected}
                                        onChange={() => onToggleSelectAll(selectableKeys, !allVisibleSelected)}
                                        aria-label={selectAllLabel}
                                    />
                                )}
                            </th>
                        )}
                        {columns.map((column) => {
                            const sortable = sort && column.sortKey;
                            const active = sortable && sort.key === column.sortKey;
                            return (
                                <th
                                    key={column.key}
                                    scope="col"
                                    // aria-sort is what tells a screen reader which column
                                    // orders the table, and in which direction.
                                    aria-sort={active ? (sort.direction === 'asc' ? 'ascending' : 'descending') : undefined}
                                >
                                    {sortable ? (
                                        <button
                                            type="button"
                                            className="th-sort"
                                            onClick={() => sort.onSort(column.sortKey!)}
                                        >
                                            {column.label}
                                            <span aria-hidden="true">{active ? (sort.direction === 'asc' ? ' ↑' : ' ↓') : ''}</span>
                                        </button>
                                    ) : (
                                        column.label
                                    )}
                                </th>
                            );
                        })}
                    </tr>
                </thead>
                <tbody>
                    {rows.map((row, rowIndex) => {
                        const url = href?.(row);
                        const key = rowKey(row);
                        return (
                            <tr
                                key={`${key}-${rowIndex}`}
                                className={[url && 'is-link', selected?.has(key) && 'is-selected'].filter(Boolean).join(' ') || undefined}
                                onClick={url ? followRowLink : undefined}
                            >
                                {selectable && <td className="td-select">{checkbox(row, key)}</td>}
                                {columns.map((column, i) => (
                                    <td key={column.key}>
                                        {i === 0 && url ? <Link to={url}>{cell(row, column)}</Link> : cell(row, column)}
                                    </td>
                                ))}
                            </tr>
                        );
                    })}
                </tbody>
            </table>
        </div>
    );
}

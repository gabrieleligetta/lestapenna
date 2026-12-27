import { describe, it, expect, afterEach, vi } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DataTable, type Column } from './DataTable';
import { renderWithProviders } from '../test/renderWithProviders';
import { setViewportWidth } from '../test/media';

interface Row {
    id: string;
    name: string;
    role: string;
}

const ROWS: Row[] = [
    { id: 'ab12c', name: 'Helena', role: 'Innkeeper' },
    { id: 'de34f', name: 'Corvo', role: 'Fence' },
];

const COLUMNS: Array<Column<Row>> = [
    { key: 'name', label: 'Name', sortKey: 'name', render: (row) => row.name },
    { key: 'role', label: 'Role', sortKey: 'role', render: (row) => row.role },
];

function render(width: number) {
    setViewportWidth(width);
    return renderWithProviders(
        <DataTable
            columns={COLUMNS}
            rows={ROWS}
            rowKey={(row) => row.id}
            href={(row) => `/npcs/${row.id}`}
        />,
    );
}

afterEach(() => setViewportWidth(0));

describe('DataTable', () => {
    it('links the first cell instead of handling a row click', () => {
        render(1024);

        // A row onClick cannot be opened in a new tab, copied, or tabbed to.
        expect(screen.getByRole('link', { name: 'Helena' })).toHaveAttribute('href', '/npcs/ab12c');
        expect(screen.getByRole('link', { name: 'Corvo' })).toHaveAttribute('href', '/npcs/de34f');
    });

    it('follows the link from anywhere on the row', async () => {
        render(1024);
        const link = screen.getByRole('link', { name: 'Helena' });
        const followed = vi.fn((event: Event) => event.preventDefault());
        link.addEventListener('click', followed);

        await userEvent.click(screen.getByText('Innkeeper'));
        expect(followed).toHaveBeenCalledTimes(1);
    });

    it('shows rows with prose as cards at every width', () => {
        setViewportWidth(1024);
        renderWithProviders(
            <DataTable columns={COLUMNS} rows={ROWS} rowKey={(row) => row.id} body={(row) => `About ${row.name}`} />,
        );
        expect(screen.queryByRole('table')).toBeNull();
        expect(screen.getByText('About Helena')).toBeInTheDocument();
    });

    it('renders a real table above the 640px breakpoint', () => {
        render(1024);

        expect(screen.getByRole('table')).toBeInTheDocument();
        expect(screen.getByRole('columnheader', { name: 'Role' })).toBeInTheDocument();
    });

    it('switches to cards below it, rather than scrolling prose sideways', () => {
        render(375);

        expect(screen.queryByRole('table')).toBeNull();
        // The header becomes a per-card label, so the data stays self-describing.
        expect(screen.getAllByText('Role')).toHaveLength(2);
        expect(screen.getByRole('link', { name: 'Helena' })).toBeInTheDocument();
    });

    it('keeps sorting available in card mode', async () => {
        setViewportWidth(375);
        const onSort = vi.fn();
        renderWithProviders(
            <DataTable
                columns={COLUMNS}
                rows={ROWS}
                rowKey={(row) => row.id}
                sort={{
                    key: 'name',
                    direction: 'asc',
                    onSort,
                    label: 'Sort by',
                    ascendingLabel: 'Ascending',
                    descendingLabel: 'Descending',
                }}
            />,
        );

        await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Sort by' }), 'role');
        expect(onSort).toHaveBeenCalledWith('role');
        await userEvent.click(screen.getByRole('button', { name: 'Ascending' }));
        expect(onSort).toHaveBeenCalledWith('name');
    });

    it('disables protected rows and excludes them from select-all', () => {
        setViewportWidth(1024);
        const onToggleSelectAll = vi.fn();

        renderWithProviders(
            <DataTable
                columns={COLUMNS}
                rows={ROWS}
                rowKey={(row) => row.id}
                selected={new Set()}
                onToggleSelect={vi.fn()}
                onToggleSelectAll={onToggleSelectAll}
                isRowSelectable={(row) => row.id !== 'ab12c'}
                selectLabel={(row) => `Select ${row.name}`}
                selectAllLabel="Select all"
            />,
        );

        expect(screen.getByRole('checkbox', { name: 'Select Helena' })).toBeDisabled();
        expect(screen.getByRole('checkbox', { name: 'Select Corvo' })).toBeEnabled();

        screen.getByRole('checkbox', { name: 'Select all' }).click();
        expect(onToggleSelectAll).toHaveBeenCalledWith(['de34f'], true);
    });
});

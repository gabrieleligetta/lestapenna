import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { TabPanel, Tabs } from './Tabs';

function TabsHarness() {
    const [current, setCurrent] = useState('first');
    return (
        <>
            <Tabs
                tabs={[
                    { id: 'first', label: 'First' },
                    { id: 'second', label: 'Second' },
                    { id: 'third', label: 'Third' },
                ]}
                current={current}
                label="Sections"
                onChange={setCurrent}
            />
            <TabPanel id={current}>{current}</TabPanel>
        </>
    );
}

describe('Tabs', () => {
    it('moves selection and keyboard focus together', () => {
        render(<TabsHarness />);
        const first = screen.getByRole('tab', { name: 'First' });
        first.focus();

        fireEvent.keyDown(first, { key: 'ArrowRight' });

        const second = screen.getByRole('tab', { name: 'Second', selected: true });
        expect(second).toHaveFocus();
        expect(second).toHaveAttribute('tabindex', '0');
    });

    it('supports Home and End without leaving focus behind', () => {
        render(<TabsHarness />);
        const first = screen.getByRole('tab', { name: 'First' });
        first.focus();

        fireEvent.keyDown(first, { key: 'End' });
        const third = screen.getByRole('tab', { name: 'Third', selected: true });
        expect(third).toHaveFocus();

        fireEvent.keyDown(third, { key: 'Home' });
        expect(screen.getByRole('tab', { name: 'First', selected: true })).toHaveFocus();
    });
});

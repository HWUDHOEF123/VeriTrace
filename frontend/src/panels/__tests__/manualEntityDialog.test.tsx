import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { makeSnapshot, resetStore } from './harness';
import { ManualEntityDialog } from '../ManualEntityDialog';

describe('ManualEntityDialog duplicate hint', () => {
  it('matches aliases and ignores the entity being edited', () => {
    const snapshot = makeSnapshot();
    snapshot.entities[0].aliases = ['小周'];
    resetStore({ snapshot });
    const onClose = vi.fn();
    const { rerender } = render(<ManualEntityDialog caseId="case-1" id="new" onClose={onClose} />);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: '小周' } });
    expect(screen.getByRole('status')).toHaveTextContent('已存在：周宁（人物）');
    rerender(<ManualEntityDialog caseId="case-1" id="ent-1" onClose={onClose} />);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: '周宁' } });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});

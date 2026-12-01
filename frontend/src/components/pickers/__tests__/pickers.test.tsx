import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { makeEntity, makeRelation } from '../../../panels/__tests__/harness';
import { EntityPicker } from '../EntityPicker';
import { RelationPicker } from '../RelationPicker';

describe('EntityPicker', () => {
  it('searches aliases and selects with the keyboard', () => {
    const change = vi.fn();
    render(<EntityPicker label="实体" entities={[makeEntity({ id: 'a', name: '林真', type: 'Person', aliases: ['阿真'] })]} value="" onChange={change} />);
    const input = screen.getByRole('combobox', { name: '实体' });
    fireEvent.change(input, { target: { value: '阿真' } }); fireEvent.keyDown(input, { key: 'Enter' });
    expect(change).toHaveBeenCalledWith('a');
  });
  it('limits results to fifty', () => {
    render(<EntityPicker label="实体" entities={Array.from({ length: 60 }, (_, i) => makeEntity({ id: `${i}`, name: `名${i}`, type: 'Person' }))} value="" onChange={vi.fn()} />);
    fireEvent.focus(screen.getByRole('combobox', { name: '实体' }));
    expect(screen.getAllByRole('option')).toHaveLength(50);
  });
  it('searches relations, selects by keyboard, prioritizes shared endpoints, and caps results', () => {
    const change = vi.fn();
    const relations = Array.from({ length: 55 }, (_, index) => makeRelation({
      id: `r${index}`, from_entity: index === 54 ? 'shared' : `from${index}`, to_entity: 'to',
      predicate: '关联', statement: `项目 ${index}`,
    }));
    render(<RelationPicker label="关系" relations={relations} entities={[]} value="" onChange={change} sharedEndpoint="shared" />);
    const input = screen.getByRole('combobox', { name: '关系' });
    fireEvent.change(input, { target: { value: '项目' } });
    expect(screen.getAllByRole('option')).toHaveLength(50);
    expect(screen.getAllByRole('option')[0]).toHaveTextContent('shared → to');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(change).toHaveBeenCalledWith('r54');
  });
});

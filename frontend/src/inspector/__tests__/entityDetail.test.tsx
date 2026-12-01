import { end, evidence, makeRelation, makeSnapshot, makeDecision, setSnapshot, button, historyButton, EditableInspector } from './harness';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import * as api from '../../api/client';
import { useWorkbenchStore } from '../../store/workbenchStore';
import { RightInspector } from '../RightInspector';

describe('RightInspector v2 [F2][F4][F5][F6]', () => {
  it('clamps the summary and searches 60 related relations in descending start order [R7][F2]', () => {
    const snapshot = makeSnapshot();
    const summary = '第一行\n第二行\n第三行\n第四行\n第五行';
    const entity = { ...snapshot.entities[0], summary };
    const relations = Array.from({ length: 60 }, (_, index) => makeRelation({
      id: `record-${index}`, statement: `编号 ${index}`, display_valid_at_ts: end - 60 + index,
    }));
    useWorkbenchStore.setState({ snapshot: { ...snapshot, entities: [entity, ...snapshot.entities.slice(1)], relations }, asOfTs: end });
    useWorkbenchStore.getState().navigateInspector({ kind: 'entity', id: entity.id });
    render(<RightInspector />);

    const summaryRegion = screen.getByRole('region', { name: '摘要' });
    const summaryText = summaryRegion.querySelector('p');
    expect(summaryText).toHaveClass('vt-detail-clamp-four');
    fireEvent.click(button('展开摘要'));
    expect(summaryText).not.toHaveClass('vt-detail-clamp-four');
    expect(button('收起摘要')).toHaveAttribute('aria-expanded', 'true');
    const incident = within(screen.getByRole('region', { name: '关联关系' }));
    expect(incident.getAllByRole('button', { name: /^编号 / }).map(row => row.textContent))
      .toEqual([...relations].reverse().map(relation => relation.statement));
    expect(incident.getAllByText('归属与任职')).toHaveLength(60);
    fireEvent.change(incident.getByRole('searchbox', { name: '搜索关联关系' }), { target: { value: '编号 59' } });
    expect(incident.getByRole('button', { name: '编号 59' })).toBeVisible();
    expect(incident.queryByRole('button', { name: '编号 58' })).not.toBeInTheDocument();
  });

  it('loads full evidence in batches of at most 200 after the timeline settles and details expand [R7][F2]', async () => {
    const base = makeSnapshot();
    const relations = Array.from({ length: 201 }, (_, index) => makeRelation({ id: `batch-${index}` }));
    setSnapshot({ ...base, relations });
    const request = vi.spyOn(api, 'getRelationEvidenceBatch').mockImplementation(async (_case, { relation_ids }) => ({
      version: base.version,
      relations: relation_ids.map(id => ({ relation_id: id, evidences: [{
        ...evidence, id, excerpt: `全文 ${id}`, chunk: { index: 1, start: 42, end: 99 },
        raw_from_entity: 'ent-a', raw_to_entity: 'ent-b', statement: '原始摘录', modality: 'stated',
        asserted_by: null, auto_tags: [], valid_at_ts: null, invalid_at_ts: null,
      }] })),
    }));
    try {
      useWorkbenchStore.setState({ isScrubbing: true });
      useWorkbenchStore.getState().navigateInspector({ kind: 'entity', id: 'ent-a' });
      render(<RightInspector />);
      expect(request).not.toHaveBeenCalled();
      const region = within(screen.getByRole('region', { name: '支撑证据摘录' }));
      fireEvent.click(region.getByRole('heading', { name: '支撑证据摘录' }));
      expect(await region.findByText('时间轴停稳后加载支撑证据')).toBeVisible();
      expect(request).not.toHaveBeenCalled();
      act(() => useWorkbenchStore.setState({ isScrubbing: false }));
      await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
      expect(request.mock.calls.map(([, body]) => body.relation_ids.length)).toEqual([200, 1]);
      fireEvent.click(region.getByText('201 条关系'));
      expect(await region.findByText('全文 batch-200')).toBeVisible();
      expect(region.getAllByTitle('块偏移 42–99')[0]).toHaveTextContent('块 #1');
      expect(region.queryByText('(42–99)')).not.toBeInTheDocument();
    } finally {
      request.mockRestore();
    }
  });

  it('keeps the entity edit in the header and leaves merge and path actions to the canvas [F2][F5][09]', () => {
    useWorkbenchStore.getState().navigateInspector({ kind: 'entity', id: 'ent-a' });
    render(<EditableInspector />);

    const edit = button('编辑实体');
    expect(edit.closest('header')).toBeInTheDocument();
    expect(edit).toHaveClass('vt-btn-icon');
    const detail = within(screen.getByRole('region', { name: '详情' }));
    expect(detail.queryByText('合并实体', { exact: true })).not.toBeInTheDocument();
    expect(detail.queryByRole('button', { name: /^查找关联路径$/ })).not.toBeInTheDocument();
  });

  it('restores the entity appearance-time override through the v2 overlay', async () => {
    const snapshot = makeSnapshot();
    const entity = { ...snapshot.entities[0], origin: 'manual_linked' as const, first_seen_override_ts: end };
    const patchEntityOverlay = vi.fn().mockResolvedValue({ version: 4 });
    useWorkbenchStore.setState({ snapshot: { ...snapshot, entities: [entity, ...snapshot.entities.slice(1)] }, patchEntityOverlay });
    useWorkbenchStore.getState().navigateInspector({ kind: 'entity', id: entity.id });
    render(<EditableInspector />);
    const detail = within(screen.getByRole('region', { name: '详情' }));
    expect(detail.getByRole('heading', { name: entity.name })).toBeVisible();
    expect(detail.getByText(/手动覆写/)).toBeVisible();
    expect(detail.queryByRole('textbox')).not.toBeInTheDocument();
    expect(detail.queryByRole('button', { name: /重命名显示|修改首次出现时间/ })).not.toBeInTheDocument();
    fireEvent.click(button('编辑实体'));
    fireEvent.click(screen.getByRole('checkbox', { name: '恢复自动计算' }));
    fireEvent.click(button('保存'));
    await waitFor(() => expect(patchEntityOverlay).toHaveBeenCalledExactlyOnceWith('case-1', entity.id, { version: 3, first_seen_override_ts: null }));
  });

  it('restores hidden objects from the case overview and opens their details without changing selection [F2][09]', async () => {
    const base = makeSnapshot();
    const entity = { ...base.entities[0], hidden: true };
    const fact = { ...base.relations[0], hidden: true };
    const snapshot = { ...base, entities: [entity, ...base.entities.slice(1)], relations: [fact, base.relations[1]] };
    const updateVisibility = vi.fn().mockResolvedValue(2);
    useWorkbenchStore.setState({ snapshot, updateVisibility });
    render(<RightInspector />);

    const hiddenRegion = screen.getByRole('region', { name: '已隐藏对象' });
    const hidden = within(hiddenRegion);
    fireEvent.click(hidden.getByRole('button', { name: `恢复显示 ${entity.name}` }));
    await waitFor(() => expect(updateVisibility).toHaveBeenCalledExactlyOnceWith(snapshot.case.id, {
      version: snapshot.version, entities: [{ id: entity.id, hidden: false }], relations: [],
    }));
    const restoreAll = hidden.getByRole('button', { name: '全部恢复' });
    expect(restoreAll.closest('summary')).toBeNull();
    fireEvent.click(restoreAll);
    await waitFor(() => expect(updateVisibility).toHaveBeenLastCalledWith(snapshot.case.id, {
      version: snapshot.version, entities: [{ id: entity.id, hidden: false }], relations: [{ id: fact.id, hidden: false }],
    }));
    expect(hiddenRegion.querySelector('details')).toHaveAttribute('open');
    fireEvent.click(hidden.getByRole('button', { name: fact.statement! }));
    expect(screen.getByText('有效时间区间')).toBeVisible();
    expect(useWorkbenchStore.getState().selectedRelationIds).toEqual([]);
  });

  it('groups active merges in case details and splits individual members [F2][09]', async () => {
    const base = makeSnapshot();
    const [person, org] = base.entities;
    const canonical = { ...person, display_name: '张总', merged_ids: ['member-a', 'member-b'], merged_members: [
      { id: 'member-a', name: '张三', type: person.type, merge_id: 'merge-a' },
      { id: 'member-b', name: '老张', type: person.type, merge_id: 'merge-b' },
    ] };
    const other = { ...org, merged_ids: ['member-c'], merged_members: [
      { id: 'member-c', name: '星辰', type: org.type, merge_id: 'merge-c' },
    ] };
    const splitMerge = vi.fn().mockResolvedValue(true);
    const snapshot = { ...base, entities: [canonical, other, ...base.entities.slice(2)] };
    useWorkbenchStore.setState({ snapshot, splitMerge });
    const { rerender } = render(<RightInspector />);

    const region = screen.getByRole('region', { name: '已合并实体' });
    expect(region.previousElementSibling).toBe(screen.getByRole('region', { name: '已隐藏对象' }));
    const merged = within(region);
    expect(merged.getByText('3 条')).toBeVisible();
    const canonicalLink = merged.getByRole('button', { name: '张总' });
    const personGroup = within(canonicalLink.closest('li')!);
    expect(personGroup.getByText('← 张三')).toBeVisible();
    expect(personGroup.getByText('← 老张')).toBeVisible();
    const orgGroup = within(merged.getByRole('button', { name: org.name }).closest('li')!);
    expect(orgGroup.getByText('← 星辰')).toBeVisible();
    await act(async () => fireEvent.click(personGroup.getByRole('button', { name: '拆分复原 老张' })));
    expect(splitMerge).toHaveBeenCalledExactlyOnceWith('merge-b');

    fireEvent.click(canonicalLink);
    expect(screen.getByRole('heading', { name: '张总' })).toBeVisible();
    expect(useWorkbenchStore.getState()).toMatchObject({
      inspectionTarget: { kind: 'entity', id: canonical.id },
      selectedEntityIds: [],
    });
    fireEvent.click(historyButton('后退'));
    rerender(<RightInspector readOnly />);
    const readOnlyMerged = within(screen.getByRole('region', { name: '已合并实体' }));
    expect(readOnlyMerged.getByRole('button', { name: '张总' })).toBeVisible();
    expect(readOnlyMerged.queryByRole('button', { name: /^拆分复原/ })).not.toBeInTheDocument();
  });

  it('lists merge-internal relations with raw direction, hidden history and full details [F2][F3]', async () => {
    const base = makeSnapshot();
    const [person, ...others] = base.entities;
    const canonical = { ...person, display_name: '张总', merged_members: [
      { id: 'member-a', name: '张三', type: person.type, merge_id: 'merge-a' },
      { id: 'member-b', name: '老张', type: person.type, merge_id: 'merge-b' },
    ] };
    const internal = makeRelation({ to_entity: person.id, raw_from_entity: 'member-b', raw_to_entity: 'member-a',
      statement: '老张联系张三', invalid_at_ts: end, hidden: true, has_open_conflict: true });
    const loop = makeRelation({ id: 'loop', to_entity: person.id, statement: '张伟联系自己' });
    const outgoing = makeRelation({ id: 'out', statement: '张伟联系星辰科技' });
    const incoming = makeRelation({ id: 'in', from_entity: 'ent-b', to_entity: person.id, statement: '星辰科技联系张伟' });
    useWorkbenchStore.setState({
      snapshot: { ...base, entities: [canonical, ...others], relations: [internal, loop, outgoing, incoming] }, asOfTs: end,
    });
    useWorkbenchStore.getState().inspectTarget({ kind: 'entity', id: person.id }, false);
    render(<RightInspector />);

    expect(screen.getByText('关系', { selector: 'dt' }).nextElementSibling).toHaveTextContent('4 · 1 关联实体');
    expect(screen.getByText('信源', { selector: 'dt' }).nextElementSibling).toHaveTextContent('1 · T1 1');
    const incident = within(screen.getByRole('region', { name: '关联关系' }));
    for (const relation of [loop, outgoing, incoming]) {
      expect(incident.getByRole('button', { name: relation.statement! })).toBeVisible();
    }
    fireEvent.click(incident.getByRole('radio', { name: '组内关系 1' }));
    const group = within(incident.getByRole('list', { name: '组内关系' }));
    expect(group.getByText('老张 → 张三', { exact: false })).toBeVisible();
    expect(group.getByText('已隐藏')).toBeVisible();
    expect(group.getByText('历史阶段')).toBeVisible();
    expect(group.getByText('主张冲突')).toBeVisible();
    for (const relation of [loop, outgoing, incoming]) {
      expect(group.queryByRole('button', { name: relation.statement! })).not.toBeInTheDocument();
    }
    fireEvent.click(group.getByRole('button', { name: internal.statement! }));
    expect(screen.getByRole('heading', { name: internal.statement! })).toBeVisible();
    expect(screen.getByLabelText('关系端点')).toHaveTextContent(/张总\s*（老张）.*→.*张总\s*（张三）/);
    expect(screen.getByRole('region', { name: '来源记录' })).toHaveTextContent(evidence.excerpt!);
    await waitFor(() => expect(useWorkbenchStore.getState().loadEvidenceForRelation).toHaveBeenCalledWith(internal.id));
    expect(useWorkbenchStore.getState()).toMatchObject({ selectedRelationIds: [], inspectorFocus: null });
  });

  it('offers only the current batch undo on its main entity and hides it after a member splits [F2][09]', async () => {
    const base = makeSnapshot();
    const [person, ...others] = base.entities;
    const canonical = { ...person, merged_members: [
      { id: 'member-a', name: '张三', type: person.type, merge_id: 'merge-a' },
      { id: 'member-b', name: '老张', type: person.type, merge_id: 'merge-b' },
    ] };
    const snapshot = { ...base, entities: [canonical, ...others] };
    const batch = makeDecision({ object_type: 'entity', object_id: canonical.id, action: 'merge_entities', inputs: {
      canonical_id: canonical.id, alias_ids: ['member-a', 'member-b'], merge_ids: ['merge-a', 'merge-b'], target_revisions: [],
    } });
    const splitMerge = vi.fn(async () => {
      setSnapshot({ ...snapshot, entities: [{ ...canonical, merged_members: canonical.merged_members.slice(1) }, ...others] });
      useWorkbenchStore.setState({ decisions: [{ ...batch, undo: { eligible: false, reason: 'target_changed' } }] });
      return true;
    });
    useWorkbenchStore.setState({ snapshot, decisions: [batch], splitMerge });
    const { rerender } = render(<RightInspector />);
    const recent = within(screen.getByRole('region', { name: '近期操作' }));
    expect(recent.getAllByText('合并实体', { exact: true })).toHaveLength(1);
    expect(recent.queryByRole('button', { name: /撤销/ })).not.toBeInTheDocument();
    fireEvent.click(recent.getByRole('button', { name: '张伟 ⇐ 张三、老张' }));

    fireEvent.click(screen.getByRole('heading', { name: '已合并实体' }));
    expect(button('撤销本次合并')).toBeEnabled();
    expect(screen.getAllByRole('button', { name: '拆分复原' })).toHaveLength(2);
    rerender(<RightInspector readOnly />);
    expect(screen.queryByRole('button', { name: '撤销本次合并' })).not.toBeInTheDocument();
    rerender(<RightInspector />);
    act(() => useWorkbenchStore.setState({ decisions: [{ ...batch, undone: true, undo: { eligible: false, reason: 'already_undone' } }] }));
    expect(screen.queryByRole('button', { name: '撤销本次合并' })).not.toBeInTheDocument();
    act(() => useWorkbenchStore.setState({ decisions: [batch] }));
    await act(async () => fireEvent.click(screen.getAllByRole('button', { name: '拆分复原' })[0]));
    expect(splitMerge).toHaveBeenCalledExactlyOnceWith('merge-a');
    expect(screen.queryByRole('button', { name: '撤销本次合并' })).not.toBeInTheDocument();
    expect(button('拆分复原')).toBeEnabled();
  });
});

import { firstSeen, makeEntity, makeRelation, makeSnapshot, resetStore, renderCaseApp } from './harness';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/client';
import type { Entity } from '../../api/types';
import { GraphCanvas } from '../../canvas/GraphCanvas';
import { useWorkbenchStore } from '../../store/workbenchStore';
import { EntityEditDialog } from '../EntityEditDialog';
import { MergeEntityModal } from '../MergeEntityModal';

describe('VeriTrace M2 Panels & Modals', () => {
  it('[F2][09] edits a manual entity and retries only the failed overlay at the new case revision', async () => {
    const snapshot = makeSnapshot();
    const entity: Entity = { ...snapshot.entities[0], origin: 'manual',
      manual_metadata: { name: '旧货场', type: 'Location', aliases: ['旧址'], notes: null } };
    snapshot.entities[0] = entity;
    const body = { name: '新货场', type: 'Object' as const, aliases: ['陆运站', '货场'], notes: '更新备注' };
    const updateManualEntity = vi.fn(async () => {
      useWorkbenchStore.setState({ snapshot: { ...snapshot, version: 4, entities: [
        { ...entity, ...body, manual_metadata: body },
      ] } });
      return true;
    });
    const patchEntityOverlay = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ version: 5 });
    const onClose = vi.fn();
    resetStore({ snapshot, updateManualEntity, patchEntityOverlay });
    render(<EntityEditDialog caseId="case-1" entity={entity} onClose={onClose} />);
    const dialog = within(screen.getByRole('dialog', { name: '编辑实体' }));
    expect(dialog.getByLabelText('实体来源')).toHaveValue('手动创建');
    expect(dialog.getByLabelText('实体来源')).toBeDisabled();
    expect(dialog.getByLabelText('子类型')).toBeDisabled();
    expect(dialog.getByLabelText('摘要')).toBeDisabled();
    expect(dialog.getByLabelText(`首次出现时间（${snapshot.case.timezone}）`)).toBeDisabled();
    expect(dialog.getByLabelText('名称')).toHaveValue('旧货场');
    fireEvent.change(dialog.getByLabelText('名称'), { target: { value: '新货场' } });
    fireEvent.click(within(dialog.getByRole('group', { name: '类型' })).getByRole('button', { name: '物品' }));
    fireEvent.change(dialog.getByLabelText('别名'), { target: { value: '陆运站\n货场' } });
    fireEvent.change(dialog.getByLabelText('人工备注'), { target: { value: '更新备注' } });
    fireEvent.change(dialog.getByLabelText('显示名称'), { target: { value: '码头调度站' } });
    const save = dialog.getByRole('button', { name: '保存' });
    fireEvent.click(save);
    expect(await dialog.findByRole('alert')).toHaveTextContent('实体保存失败');
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(save);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(updateManualEntity).toHaveBeenCalledExactlyOnceWith('case-1', entity.id, { ...body, version: 3 });
    expect(patchEntityOverlay.mock.calls).toEqual([
      ['case-1', entity.id, { version: 4, display_name: '码头调度站' }],
      ['case-1', entity.id, { version: 4, display_name: '码头调度站' }],
    ]);
  });

  it('[FE-06][F2] uses a native merge dialog and guards dismissal and repeat submission while pending', async () => {
    let settleMerge!: (result: boolean) => void;
    const mergeEntities = vi.fn(() => new Promise<boolean>(resolve => { settleMerge = resolve; }));
    const onClose = vi.fn();
    const snapshot = makeSnapshot();
    snapshot.entities[1] = { ...snapshot.entities[1], type: 'Person', name: '周宁同名记录' };
    resetStore({ mergeEntities, snapshot, selectedEntityIds: ['ent-1', 'ent-2'] });

    render(
      <MergeEntityModal
        caseId="case-1"
        entityIds={['ent-1', 'ent-2']}
        onClose={onClose}
      />,
    );

    expect(screen.getByText('周宁')).toBeInTheDocument();
    expect(screen.getByText('周宁同名记录')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /周宁同名记录/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认' }));
    const dialog = screen.getByRole('dialog', { name: '合并实体' });
    expect(dialog).toBeInstanceOf(HTMLDialogElement);
    expect(dialog).toHaveAttribute('open');
    expect(fireEvent(dialog, new Event('cancel', { cancelable: true }))).toBe(false);
    for (const name of ['关闭', '取消']) {
      const dismiss = within(dialog).getByRole('button', { name });
      expect(dismiss).toBeDisabled();
      fireEvent.click(dismiss);
    }
    fireEvent.submit(dialog.querySelector('form')!);
    expect(mergeEntities).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();

    expect(mergeEntities).toHaveBeenCalledWith('case-1', {
      canonical_id: 'ent-2', alias_ids: ['ent-1'], version: snapshot.version,
    });
    await act(async () => settleMerge(true));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('[F2] locks the uncertain merge dialog and lets a fresh dialog confirm at the same revision', async () => {
    const snapshot = makeSnapshot();
    snapshot.entities[1] = { ...snapshot.entities[1], type: 'Person' };
    const ids = ['ent-1', 'ent-2'];
    const mergeEntities = vi.fn().mockRejectedValueOnce(new Error('Merge outcome is unknown')).mockResolvedValueOnce(true);
    renderCaseApp(snapshot, { mergeEntities, selectedEntityIds: ids });
    await screen.findByTestId('right-tool-rail');
    const { onOpenMergeModal } = vi.mocked(GraphCanvas).mock.lastCall![0];
    act(() => onOpenMergeModal(ids));
    const confirm = () => screen.getByRole('button', { name: '确认' });
    fireEvent.click(await screen.findByRole('button', { name: '确认' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('暂时无法确认合并结果');
    expect(confirm()).toBeDisabled();
    fireEvent.submit(screen.getByRole('dialog').querySelector('form')!);
    const body = { canonical_id: 'ent-1', alias_ids: ['ent-2'], version: snapshot.version };
    expect(mergeEntities).toHaveBeenCalledExactlyOnceWith('case-1', body);

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    act(() => onOpenMergeModal(ids));
    expect(confirm()).toBeEnabled();
    expect(mergeEntities).toHaveBeenCalledOnce();
    fireEvent.click(confirm());
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(mergeEntities).toHaveBeenCalledTimes(2);
    expect(mergeEntities).toHaveBeenLastCalledWith('case-1', body);
  });

  it('[FE-06][F2] leaves a replacement merge dialog open when the previous request succeeds', async () => {
    let settleMerge!: (result: boolean) => void;
    const mergeEntities = vi.fn(() => new Promise<boolean>(resolve => { settleMerge = resolve; }));
    const snapshot = makeSnapshot();
    snapshot.entities[1] = { ...snapshot.entities[1], type: 'Person' };
    renderCaseApp(snapshot, { mergeEntities, selectedEntityIds: ['ent-1', 'ent-2'] });
    await screen.findByTestId('right-tool-rail');
    const { onOpenMergeModal } = vi.mocked(GraphCanvas).mock.lastCall![0];
    act(() => onOpenMergeModal(['ent-1', 'ent-2']));
    fireEvent.click(await screen.findByRole('button', { name: '确认' }));
    expect(mergeEntities).toHaveBeenCalledOnce();
    act(() => {
      useWorkbenchStore.setState({ selectedEntityIds: ['ent-2', 'ent-1'] });
      onOpenMergeModal(['ent-2', 'ent-1']);
    });
    const name = screen.getByRole('textbox', { name: '合并后主实体名称' });
    fireEvent.change(name, { target: { value: '未保存的主名称' } });
    await act(async () => settleMerge(true));
    expect(screen.getByRole('dialog', { name: '合并实体' })).toContainElement(name);
    expect(name).toHaveValue('未保存的主名称');
  });

  it('[F2] previews projected history and retains an eligible primary and edited name after stale CAS', async () => {
    const snapshot = makeSnapshot();
    const ids = ['ent-1', 'ent-2', 'ent-3'];
    snapshot.entities = [
      snapshot.entities[0],
      makeEntity({ id: 'ent-2', name: '第一手动实体', type: 'Person', origin: 'manual' }),
      makeEntity({ id: 'ent-3', name: '第二手动实体', display_name: '调查别名', type: 'Person',
        origin: 'manual_linked', merged_ids: ['raw-member'] }),
      makeEntity({ id: 'outside', name: '所外实体', type: 'Organization' }),
    ];
    snapshot.relations = [
      makeRelation({ id: 'internal', from_entity: 'ent-3', raw_from_entity: 'raw-member', to_entity: 'ent-2',
        hidden: true, invalid_at_ts: firstSeen + 1 }),
      makeRelation({ id: 'existing-internal', from_entity: 'ent-3', to_entity: 'ent-3', raw_from_entity: 'raw-member' }),
      makeRelation({ id: 'external', from_entity: 'outside', to_entity: 'ent-2' }),
    ];
    const newer = { ...snapshot, version: 4, relations: [...snapshot.relations,
      makeRelation({ id: 'new-external', from_entity: 'ent-1', to_entity: 'outside' })] };
    const mergeEntities = vi.fn()
      .mockRejectedValueOnce(new ApiError(409, 'stale_version', 'stale', { current_version: 4 }))
      .mockResolvedValueOnce(true);
    const onClose = vi.fn();
    resetStore({ snapshot, selectedEntityIds: ids, mergeEntities });
    render(<MergeEntityModal caseId="case-1" entityIds={ids} onClose={onClose} />);
    const dialog = screen.getByRole('dialog', { name: '合并实体' });
    const confirm = within(dialog).getByRole('button', { name: '确认' });
    const name = within(dialog).getByRole('textbox', { name: '合并后主实体名称' });
    const alternatePrimary = within(dialog).getByRole('button', { name: /调查别名/ });
    expect(within(dialog).getByRole('button', { name: /周工/ })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: /第一手动实体/ })).toHaveAttribute('aria-pressed', 'true');
    expect(within(dialog).getByText('新增组内关系 1 条，变更外部关系 0 条')).toBeVisible();
    fireEvent.click(alternatePrimary);
    expect(name).toHaveValue('调查别名');
    expect(within(dialog).getByText('新增组内关系 1 条，变更外部关系 1 条')).toBeVisible();
    expect(within(dialog).getByText('新增组内关系的原始记录可在详情中查看。')).toBeVisible();
    fireEvent.change(name, { target: { value: '  新主名称  ' } });
    fireEvent.click(confirm);
    await waitFor(() => expect(within(dialog).getByRole('status')).toHaveTextContent('核对最新合并影响'));
    expect(confirm).toBeDisabled();
    expect(mergeEntities).toHaveBeenCalledExactlyOnceWith('case-1', {
      canonical_id: 'ent-3', alias_ids: ['ent-1', 'ent-2'], canonical_name: '新主名称', version: 3,
    });
    act(() => useWorkbenchStore.setState({ snapshot: newer }));
    expect(alternatePrimary).toHaveAttribute('aria-pressed', 'true');
    expect(name).toHaveValue('  新主名称  ');
    expect(within(dialog).getByText('新增组内关系 1 条，变更外部关系 2 条')).toBeVisible();
    expect(confirm).toBeEnabled();
    act(() => useWorkbenchStore.setState({ selectedRelationIds: ['external'] }));
    expect(confirm).toBeDisabled();
    fireEvent.submit(dialog.querySelector('form')!);
    expect(mergeEntities).toHaveBeenCalledOnce();
    act(() => useWorkbenchStore.setState({ selectedRelationIds: [] }));
    fireEvent.click(confirm);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(mergeEntities).toHaveBeenLastCalledWith('case-1', {
      canonical_id: 'ent-3', alias_ids: ['ent-1', 'ent-2'], canonical_name: '新主名称', version: 4,
    });
  });

  it('[R4] counts merge-staled conflicts and only newly parallel relations', () => {
    const snapshot = makeSnapshot();
    const ids = ['ent-1', 'ent-2'];
    snapshot.entities[1] = { ...snapshot.entities[1], type: 'Person' };
    snapshot.relations.push(
      makeRelation({ id: 'outside-a', from_entity: 'ent-1', to_entity: 'outside', relation_type: 'RELATED_TO', modality: 'stated' }),
      makeRelation({ id: 'outside-b', from_entity: 'ent-2', to_entity: 'outside', relation_type: 'RELATED_TO', modality: 'stated' }),
      makeRelation({ id: 'old-parallel-a', from_entity: 'outside', to_entity: 'ent-1', relation_type: 'RELATED_TO' }),
      makeRelation({ id: 'old-parallel-b', from_entity: 'outside', to_entity: 'ent-1', relation_type: 'RELATED_TO' }),
    );
    resetStore({ snapshot, selectedEntityIds: ids });
    render(<MergeEntityModal caseId="case-1" entityIds={ids} onClose={vi.fn()} />);
    const dialog = screen.getByRole('dialog', { name: '合并实体' });
    expect(within(dialog).getByText('1 条待复核冲突会因端点重合而无法裁决')).toBeVisible();
    expect(within(dialog).getByText('1 组可能重复的关系')).toBeVisible();
  });
});

import { makeSnapshot, resetStore } from './harness';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { SourceDeletionPreview } from '../../api/types';
import { useWorkbenchStore } from '../../store/workbenchStore';
import { SourceEditDialog } from '../SourceEditDialog';

describe('VeriTrace M2 Panels & Modals', () => {
  it('[FE-08][F1] recomputes counts with retention and clears choices after a stale preview', async () => {
    const snapshot = makeSnapshot();
    const preview: SourceDeletionPreview = {
      version: snapshot.version, can_delete: true, blocked_reason: null,
      deleted_relation_ids: ['rel-1', 'rel-2'], retained_relation_ids: [], retainable_relation_ids: ['rel-1'],
      deleted_entity_ids: ['ent-1'], affected_review_ids: ['conf-1'], affected_merge_ids: [],
    };
    const previewSourceDeletion = vi.fn(async (_case, _source, version, _signal, retained?: string[]) => ({
      ...preview, version,
      ...(retained?.includes('rel-1') && {
        deleted_relation_ids: ['rel-2'], retained_relation_ids: ['rel-1'],
        deleted_entity_ids: [], affected_review_ids: [], affected_merge_ids: ['merge-1'],
      }),
    }));
    const deleteSource = vi.fn().mockResolvedValue(true);
    resetStore({ snapshot, sourceById: { 'src-1': snapshot.sources[0] }, previewSourceDeletion, deleteSource });
    render(<SourceEditDialog caseId="case-1" sourceId="src-1" onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '永久删除信源' }));
    const confirmation = screen.getByRole('dialog', { name: '删除信源「官方年报」？' });
    const dialog = within(confirmation);
    const confirm = dialog.getByRole('button', { name: '确认永久删除' });
    expect(confirm).toBeDisabled();
    const checkbox = await dialog.findByRole('checkbox', { name: '周宁负责研究院的项目' });
    expect(checkbox).not.toBeChecked();
    expect(dialog.queryByRole('checkbox', { name: '某早期投资关系' })).not.toBeInTheDocument();
    expect(dialog.getByRole('group', { name: '保留为无来源人工记录' })).toContainElement(checkbox);
    const impact = dialog.getByRole('region', { name: '预计影响' });
    expect(impact).toHaveTextContent('删除关系 2 条');
    expect(impact).toHaveTextContent('保留关系 0 条');
    fireEvent.click(checkbox);
    expect(confirm).toBeDisabled();
    expect(within(impact).getByRole('status')).toHaveTextContent('正在核对删除影响');
    fireEvent.click(checkbox);
    fireEvent.click(checkbox);
    expect(previewSourceDeletion).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(previewSourceDeletion).toHaveBeenCalledTimes(2);
    expect(previewSourceDeletion).toHaveBeenLastCalledWith('case-1', 'src-1', 3, expect.any(AbortSignal), ['rel-1']);
    expect(impact).toHaveTextContent('删除关系 1 条');
    expect(impact).toHaveTextContent('保留关系 1 条');
    expect(impact).toHaveTextContent('删除实体 0 个');
    expect(impact).toHaveTextContent('影响复核事项 0 项');
    expect(impact).toHaveTextContent('影响合并记录 1 项');

    act(() => useWorkbenchStore.setState({ snapshot: { ...snapshot, version: snapshot.version + 1 } }));
    expect(confirm).toBeDisabled();
    expect(dialog.getByRole('alert')).toHaveTextContent('案件版本已更新');
    expect(deleteSource).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: '重新核对' }));
    const freshCheckbox = await dialog.findByRole('checkbox', { name: '周宁负责研究院的项目' });
    expect(freshCheckbox).not.toBeChecked();
    fireEvent.click(freshCheckbox);
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.click(confirm);
    await waitFor(() => expect(confirmation).not.toBeInTheDocument());
    expect(previewSourceDeletion.mock.calls.map(([caseId, sourceId, version, , retained]) => [caseId, sourceId, version, retained]))
      .toEqual([
        ['case-1', 'src-1', 3, undefined], ['case-1', 'src-1', 3, ['rel-1']],
        ['case-1', 'src-1', 4, undefined], ['case-1', 'src-1', 4, ['rel-1']],
      ]);
    expect(deleteSource).toHaveBeenCalledExactlyOnceWith('case-1', 'src-1', 4, ['rel-1'], expect.any(Function));
  });

  it('[F1] deletes without retention unless the analyst checks a relation', async () => {
    const snapshot = makeSnapshot();
    const preview: SourceDeletionPreview = {
      version: snapshot.version, can_delete: true, blocked_reason: null,
      deleted_relation_ids: ['rel-1'], retained_relation_ids: [], retainable_relation_ids: ['rel-1'],
      deleted_entity_ids: [], affected_review_ids: [], affected_merge_ids: [],
    };
    const deleteSource = vi.fn().mockResolvedValue(true);
    resetStore({ snapshot, sourceById: { 'src-1': snapshot.sources[0] }, previewSourceDeletion: vi.fn().mockResolvedValue(preview), deleteSource });
    render(<SourceEditDialog caseId="case-1" sourceId="src-1" onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '永久删除信源' }));
    const confirmation = screen.getByRole('dialog', { name: '删除信源「官方年报」？' });
    const dialog = within(confirmation);
    const confirm = dialog.getByRole('button', { name: '确认永久删除' });
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.click(confirm);
    await waitFor(() => expect(confirmation).not.toBeInTheDocument());
    expect(deleteSource).toHaveBeenCalledExactlyOnceWith('case-1', 'src-1', 3, [], expect.any(Function));
  });
});

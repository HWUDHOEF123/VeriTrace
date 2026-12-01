import { makeSnapshot, resetStore } from './harness';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ObjectDeletionPreview } from '../../api/types';
import { useWorkbenchStore } from '../../store/workbenchStore';
import { ObjectDeletionDialog } from '../ObjectDeletionDialog';

describe('VeriTrace M2 Panels & Modals', () => {
  it('[F2][F4] blocks deletion during a processing chunk and submits the preview targets across graph revisions', async () => {
    const snapshot = makeSnapshot();
    const preview: ObjectDeletionPreview = {
      version: snapshot.version, can_delete: true, blocked_reason: null,
      deleted_entity_ids: ['ent-1', 'ent-merged-1', 'ent-merged-2'],
      deleted_relation_ids: ['rel-1', 'rel-2'],
      affected_review_ids: ['conf-1', 'proposal-1'],
      affected_merge_ids: ['merge-1'],
      target_versions: { 'ent-1': 1, 'ent-merged-1': 2, 'ent-merged-2': 3, 'rel-1': 4, 'rel-2': 5 },
    };
    const previewObjectDeletion = vi.fn().mockResolvedValueOnce({
      ...preview, version: null, can_delete: false, blocked_reason: 'source_busy',
    }).mockResolvedValueOnce(preview);
    let settleDelete!: (result: boolean) => void;
    const deleteObjects = vi.fn(() => new Promise<boolean>(resolve => { settleDelete = resolve; }));
    resetStore({ snapshot, previewObjectDeletion, deleteObjects });
    const targets = { entity_ids: ['ent-1'], relation_ids: ['rel-1'] };
    const onClose = vi.fn();
    const view = render(<ObjectDeletionDialog caseId="case-1" targets={targets} onClose={onClose} />);
    const element = screen.getByRole('dialog', { name: '永久删除图谱对象' });
    const dialog = within(element);
    const confirm = dialog.getByRole('button', { name: '永久删除' });
    expect(element).toHaveAccessibleDescription(/永久删除不可撤销.*原始信源文档不会被删除/);
    expect(dialog.getByRole('status')).toHaveTextContent('正在计算删除影响');
    expect(confirm).toBeDisabled();
    expect(await dialog.findByRole('alert')).toHaveTextContent('有信源切块正在处理中');
    expect(confirm).toBeDisabled();

    fireEvent.click(dialog.getByRole('button', { name: '重新预览' }));
    const impact = within(await dialog.findByRole('region', { name: '删除影响' }));
    for (const detail of ['包含 2 个已合并成员实体，将一并永久删除', '周工', '周宁负责研究院的项目', '某早期投资关系',
      '受影响的复核事项：2', '受影响的合并记录：1']) {
      expect(impact.getByText(detail)).toBeVisible();
    }
    expect(confirm).toBeEnabled();
    act(() => useWorkbenchStore.setState({ snapshot: { ...snapshot, version: snapshot.version + 1 } }));
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(confirm).toBeDisabled();
    expect(deleteObjects).toHaveBeenCalledExactlyOnceWith('case-1', { ...targets, expected_target_versions: preview.target_versions });
    await act(async () => settleDelete(true));
    expect(onClose).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(previewObjectDeletion.mock.calls.every(([, , signal]) => signal.aborted)).toBe(true);
  });
});

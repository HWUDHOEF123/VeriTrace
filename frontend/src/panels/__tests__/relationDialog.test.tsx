import { firstSeen, makeSnapshot, resetStore } from './harness';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Relation } from '../../api/types';
import { formatCaseLocalDateTimeInput } from '../../engine/temporal';
import { zhCN } from '../../i18n/zh-CN';
import { objectBrowser } from '../../i18n/zh-CN/object-browser';
import { useWorkbenchStore } from '../../store/workbenchStore';
import { RelationCreateDialog } from '../RelationCreateDialog';

describe('VeriTrace M2 Panels & Modals', () => {
  it('[F2][F4] creates a custom relation with case-local dates, tags and Q&A lineage', async () => {
    const createRelation = vi.fn().mockResolvedValue({ id: 'rel-new', version: 4 });
    const onClose = vi.fn();
    resetStore({ createRelation });
    render(<RelationCreateDialog caseId="case-1" options={{ initialEndpoints: ['ent-1', 'ent-2'] }}
      draft={{ statement: '研究院参与计划', derived_from: [{ kind: 'relation', id: 'rel-1' }] }} onClose={onClose} />);
    const dialog = within(screen.getByRole('dialog', { name: '添加关系' }));
    expect(dialog.getByRole('combobox', { name: '起点实体' })).toHaveValue('周工');
    expect(dialog.getByRole('combobox', { name: '终点实体' })).toHaveValue('研究院');
    const start = dialog.getByRole('combobox', { name: '起点实体' });
    fireEvent.focus(start);
    fireEvent.change(start, { target: { value: 'unmatched' } });
    expect(dialog.getByRole('status')).toHaveTextContent(objectBrowser.noResults);
    fireEvent.blur(start);
    fireEvent.click(within(dialog.getByRole('group', { name: '属性填写' })).getByRole('button', { name: '人工' }));
    expect(dialog.getByLabelText('核实状态')).toHaveDisplayValue('待核实');
    expect(dialog.queryByRole('button', { name: / · 自动$/ })).not.toBeInTheDocument();
    expect(dialog.getByText('默认待核实；有符合规则的信源后可自动核实。')).toBeVisible();
    expect(dialog.getByLabelText('主张口径')).toHaveDisplayValue('陈述');
    fireEvent.change(dialog.getByLabelText('核实状态'), { target: { value: 'verified' } });
    fireEvent.change(dialog.getByLabelText('备注'), { target: { value: ' 核对项目计划 ' } });
    expect(dialog.queryAllByLabelText(/置信度|证据强度/)).toHaveLength(0);
    expect(dialog.getByText('周宁负责研究院的项目')).toBeInTheDocument();
    fireEvent.click(dialog.getByRole('button', { name: '交换方向' }));
    fireEvent.change(dialog.getByLabelText('关系类型'), { target: { value: '__custom__' } });
    fireEvent.change(dialog.getByLabelText('自定义关系类型'), { target: { value: 'COOPERATES_WITH' } });
    fireEvent.change(dialog.getByLabelText('关系谓词'), { target: { value: '合作' } });
    fireEvent.change(dialog.getByLabelText('主张口径'), { target: { value: 'planned' } });
    fireEvent.change(dialog.getByLabelText('陈述方'), { target: { value: '研究院' } });
    fireEvent.click(dialog.getByRole('checkbox', { name: '仍持续' }));
    fireEvent.change(dialog.getByLabelText('开始时间（Asia/Shanghai）'), { target: { value: '2025-01-02T09:30' } });
    fireEvent.change(dialog.getByLabelText('结束时间（Asia/Shanghai）'), { target: { value: '2025-01-02T09:29' } });
    const save = dialog.getByRole('button', { name: '保存' });
    fireEvent.click(save);
    expect(dialog.getByRole('alert')).toHaveTextContent('结束时间必须晚于生效时间');
    expect(createRelation).not.toHaveBeenCalled();

    fireEvent.change(dialog.getByLabelText('结束时间（Asia/Shanghai）'), { target: { value: '2025-01-03T10:00' } });
    fireEvent.change(dialog.getByLabelText('新标签'), { target: { value: '投资' } });
    fireEvent.click(dialog.getByRole('button', { name: '添加标签' }));
    fireEvent.change(dialog.getByRole('searchbox'), { target: { value: '年报' } });
    fireEvent.click(dialog.getByRole('button', { name: '官方年报' }));
    fireEvent.click(save);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(createRelation).toHaveBeenCalledExactlyOnceWith('case-1', {
      version: 3, from_entity: 'ent-2', to_entity: 'ent-1', relation_type: 'COOPERATES_WITH',
      predicate: '合作', statement: '研究院参与计划', modality: 'planned', asserted_by: '研究院', note: '核对项目计划',
      verification_state: 'verified', valid_at_ts: Date.UTC(2025, 0, 2, 1, 30),
      invalid_at_ts: Date.UTC(2025, 0, 3, 2), tags: ['投资'],
      derived_from: [{ kind: 'relation', id: 'rel-1' }, { kind: 'source', id: 'src-1' }],
    });
  });

  it('[F2] creates a relation in automatic mode without sending legacy draft confidence', async () => {
    const createRelation = vi.fn().mockResolvedValue({ id: 'rel-new', version: 4 });
    const onClose = vi.fn();
    resetStore({ createRelation, asOfTs: firstSeen });
    render(<RelationCreateDialog caseId="case-1" options={{ initialEndpoints: ['ent-1', 'ent-2'] }}
      draft={{ confidence: 'high' }} onClose={onClose} />);
    const dialog = within(screen.getByRole('dialog', { name: '添加关系' }));
    expect(dialog.getByRole('button', { name: '自动', pressed: true })).toBeVisible();
    expect(dialog.queryByLabelText('关系谓词')).not.toBeInTheDocument();
    expect(dialog.getByText('补充信息（可选）').closest('details')).not.toHaveAttribute('open');
    fireEvent.change(dialog.getByLabelText('关系陈述'), { target: { value: ' 研究院参与计划 ' } });
    fireEvent.click(dialog.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(createRelation).toHaveBeenCalledExactlyOnceWith('case-1', {
      version: 3, from_entity: 'ent-1', to_entity: 'ent-2', statement: '研究院参与计划',
      auto_complete: true, fallback_valid_at_ts: firstSeen,
    });
  });

  it('[F2][F4] edits allowed fields with the relation revision and omits confidence', async () => {
    const patchRelation = vi.fn().mockResolvedValue({ version: 4 });
    const onClose = vi.fn();
    const snapshot = makeSnapshot();
    const editing: Relation = { ...snapshot.relations[0], origin: 'manual', tags: ['核对'], confidence: 'high', display_valid_at_ts: firstSeen + 43 };
    snapshot.relations[0] = editing;
    resetStore({ snapshot, patchRelation });
    render(<RelationCreateDialog caseId="case-1" editing={editing} onClose={onClose} />);
    const dialog = within(screen.getByRole('dialog', { name: '编辑关系' }));
    for (const label of ['起点实体', '终点实体', '关系类型', '关系谓词', '主张口径', '陈述方']) {
      expect(dialog.getByLabelText(label)).toBeDisabled();
    }
    expect(dialog.getByRole('button', { name: '交换方向' })).toBeDisabled();
    const start = dialog.getByLabelText(`开始时间（${snapshot.case.timezone}）`);
    expect(start).toBeEnabled();
    expect(start).toHaveValue(formatCaseLocalDateTimeInput(firstSeen + 43, snapshot.case.timezone));
    expect(dialog.queryAllByLabelText(/置信度|证据强度/)).toHaveLength(0);
    fireEvent.change(dialog.getByLabelText('关系陈述'), { target: { value: '修订陈述' } });
    fireEvent.click(within(dialog.getByRole('group', { name: zhCN.relation.verificationMode })).getByRole('button', { name: zhCN.relation.resetVerification }));
    fireEvent.click(dialog.getByRole('button', { name: '移除标签 核对' }));
    fireEvent.click(dialog.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(patchRelation).toHaveBeenCalledExactlyOnceWith('case-1', editing.id, {
      version: editing.version, statement: '修订陈述', tags: [], verification_state: null,
    });
  });

  it.each(['auto', 'manual'] as const)('[F2][F4] preserves %s verification drafts across snapshot versions', async origin => {
    const snapshot = makeSnapshot();
    const editing: Relation = { ...snapshot.relations[0], verification_origin: 'auto', confidence: 'high' };
    snapshot.relations[0] = editing;
    const patchRelation = vi.fn().mockResolvedValue({ version: 6 });
    resetStore({ snapshot, patchRelation });
    render(<RelationCreateDialog caseId="case-1" editing={editing} onClose={vi.fn()} />);
    const verification = screen.getByLabelText('核实状态');
    const verificationGroup = within(screen.getByRole('group', { name: zhCN.relation.verificationMode }));
    const verificationAuto = verificationGroup.getByRole('button', { name: zhCN.relation.resetVerification });
    const verificationManual = verificationGroup.getByRole('button', { name: zhCN.relation.pinVerification });
    const accept = () => fireEvent.click(screen.getByRole('button', { name: '按当前版本继续编辑' }));
    const updateRelation = (relation: Relation) => act(() => useWorkbenchStore.setState({
      snapshot: { ...snapshot, version: snapshot.version + relation.version - editing.version, relations: [relation] },
    }));

    const current: Relation = { ...editing, version: editing.version + 1,
      verification_state: 'refuted', verification_origin: 'manual', confidence: 'low', confidence_origin: 'manual' };
    updateRelation(current);
    accept();
    expect(verificationAuto).toHaveAttribute('aria-pressed', 'false');
    expect(verificationManual).toHaveAttribute('aria-pressed', 'true');
    expect(verification).toHaveValue('refuted');

    const automatic = origin === 'auto';
    if (automatic) fireEvent.click(verificationAuto);
    else fireEvent.change(verification, { target: { value: 'verified' } });
    updateRelation({ ...current, version: current.version + 1, verification_state: 'unverified', confidence: 'high', confidence_origin: 'auto' });
    accept();
    expect(verificationAuto).toHaveAttribute('aria-pressed', String(automatic));
    expect(verificationManual).toHaveAttribute('aria-pressed', String(!automatic));
    expect(verification).toHaveProperty('disabled', automatic);
    expect(verification).toHaveValue(automatic ? 'unverified' : 'verified');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(patchRelation).toHaveBeenCalledExactlyOnceWith('case-1', editing.id, {
      version: current.version + 1, verification_state: automatic ? null : 'verified',
    }));
  });

  it('[FE-18][F2] normalizes relation tags and rejects duplicates and raw controls', async () => {
    const snapshot = makeSnapshot();
    const editing = { ...snapshot.relations[0], tags: ['Café port', 'Straße'] };
    snapshot.relations[0] = editing;
    const patchRelation = vi.fn().mockResolvedValue({ version: 4 });
    resetStore({ snapshot, patchRelation });
    render(<RelationCreateDialog caseId="case-1" editing={editing} onClose={vi.fn()} />);
    const input = screen.getByRole('textbox', { name: '新标签' });
    const add = screen.getByRole('button', { name: '添加标签' });
    const save = screen.getByRole('button', { name: '保存' });
    for (const duplicate of ['  CAFE\u0301\u2003  PORT ', 'STRASSE']) {
      fireEvent.change(input, { target: { value: duplicate } });
      expect(screen.getByRole('alert')).toHaveTextContent('此标签已添加');
      expect(add).toBeDisabled();
    }
    for (const value of ['标签\t', '\t', '\u007f标签', '\ud800标签']) {
      fireEvent.change(input, { target: { value } });
      expect(screen.getByRole('alert')).toBeVisible();
      expect(add).toBeDisabled();
      expect(save).toBeDisabled();
    }
    expect(patchRelation).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '  Fac\u0327ade\u00a0  est ' } });
    fireEvent.click(add);
    fireEvent.click(save);
    await waitFor(() => expect(patchRelation).toHaveBeenCalledExactlyOnceWith('case-1', editing.id, {
      version: editing.version, tags: ['Café port', 'Straße', 'Façade est'],
    }));
  });

  it('[F2][F3][F4] retries only the relation time patch at the refreshed relation revision', async () => {
    const snapshot = makeSnapshot();
    const relation = { ...snapshot.relations[0], invalid_at_ts: firstSeen + 86_400_000 };
    snapshot.relations[0] = relation;
    const patchRelation = vi.fn(async () => {
      useWorkbenchStore.setState({ snapshot: { ...snapshot, version: 4, relations: [
        { ...relation, version: relation.version + 1, statement: '修订陈述', verification_state: 'unverified', verification_origin: 'auto' },
      ] } });
      return { version: 4, decision_id: 'edit-4' };
    });
    const patchRelationTimes = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ version: 5, decision_id: null });
    const onClose = vi.fn();
    resetStore({ snapshot, patchRelation, patchRelationTimes });
    render(<RelationCreateDialog caseId="case-1" editing={relation} onClose={onClose} />);
    const dialog = within(screen.getByRole('dialog', { name: '编辑关系' }));
    fireEvent.change(dialog.getByLabelText('关系陈述'), { target: { value: '修订陈述' } });
    const verificationGroup = within(dialog.getByRole('group', { name: zhCN.relation.verificationMode }));
    const verificationAuto = verificationGroup.getByRole('button', { name: zhCN.relation.resetVerification });
    fireEvent.click(verificationAuto);
    expect(verificationGroup.getByRole('button', { name: zhCN.relation.pinVerification })).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(dialog.getByRole('checkbox', { name: '仍持续' }));
    expect(dialog.getByLabelText(`结束时间（${snapshot.case.timezone}）`)).toBeDisabled();
    const save = dialog.getByRole('button', { name: '保存' });
    fireEvent.click(save);
    expect(await dialog.findByRole('alert')).toHaveTextContent('暂时无法保存');
    expect(verificationAuto).toHaveAttribute('aria-pressed', 'true');
    expect(dialog.getByLabelText('核实状态')).toHaveValue('unverified');
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(save);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(patchRelation).toHaveBeenCalledExactlyOnceWith('case-1', relation.id, {
      version: relation.version, statement: '修订陈述', verification_state: null,
    });
    expect(patchRelationTimes.mock.calls).toEqual([
      ['case-1', relation.id, { version: relation.version + 1, invalid_at_ts: null }],
      ['case-1', relation.id, { version: relation.version + 1, invalid_at_ts: null }],
    ]);
  });
});

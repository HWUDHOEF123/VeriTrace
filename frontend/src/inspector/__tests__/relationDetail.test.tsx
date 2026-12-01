import { start, end, source, evidence, makeRelation, makeSnapshot, makeDecision, proposal, openRelation, setSnapshot, button, historyButton, EditableInspector, saveDialog } from './harness';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/client';
import { makeReview } from '../../api/__tests__/fixtures';
import { relationColor } from '../../engine/relationColors';
import { formatCaseLocalDateTimeInput, formatTimestamp } from '../../engine/temporal';
import { useWorkbenchStore } from '../../store/workbenchStore';
import { RightInspector } from '../RightInspector';

describe('RightInspector v2 [F2][F4][F5][F6]', () => {
  it('keeps the preview and retries the missing evidence on the same relation [F2][F4]', async () => {
    const snapshot = makeSnapshot({ relations: [makeRelation({ evidence_count: 2 })] });
    const second = { ...evidence, id: 'e-2', excerpt: '完整证据中另有一条摘录' };
    const loadEvidenceForRelation = vi.fn().mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
      useWorkbenchStore.setState({ evidenceByRelationId: { 'r-1': {
        relation_id: 'r-1', evidences: [evidence, second].map(item => ({
          ...item, raw_from_entity: 'ent-a', raw_to_entity: 'ent-b', statement: '任职记录', modality: 'stated',
          asserted_by: null, auto_tags: [], valid_at_ts: null, invalid_at_ts: null,
          chunk: { index: 1, start: 0, end: 20 },
        })),
      } } });
    });
    useWorkbenchStore.setState({ snapshot, loadEvidenceForRelation });
    openRelation();
    render(<RightInspector />);
    const records = within(screen.getByRole('region', { name: '来源记录' }));
    expect(records.getByText(evidence.excerpt)).toBeVisible();
    expect(await records.findByText('部分支撑证据加载失败')).toBeVisible();
    fireEvent.click(records.getByRole('button', { name: '重试未加载的证据' }));
    expect(await records.findByText(second.excerpt)).toBeVisible();
    expect(records.queryByText('部分支撑证据加载失败')).not.toBeInTheDocument();
    expect(loadEvidenceForRelation.mock.calls).toEqual([['r-1'], ['r-1']]);
  });

  it('shows readable hypothesis and synthetic badges and follows possible duplicates [R7][F2]', () => {
    const base = makeSnapshot();
    const relation = makeRelation({
      possible_duplicate_of: ['r-2'], valid_at_inferred: true, is_unsourced_hypothesis: true,
      has_synthetic_evidence: true, evidences: [{ ...evidence, synthetic: false }],
    });
    setSnapshot({ ...base, relations: [relation, base.relations[1]] });
    openRelation();
    render(<RightInspector />);
    const header = within(screen.getByRole('heading', { name: relation.statement! }).closest('header')!);
    expect(header.getByText('人工猜想')).toBeVisible();
    expect(header.getByText('推算')).toBeVisible();
    expect(header.getByText('推演')).toBeVisible();
    expect(screen.getByText('可能重复')).toBeVisible();
    fireEvent.click(button(base.relations[1].statement!));
    expect(screen.getByRole('heading', { name: base.relations[1].statement! })).toBeVisible();
  });

  it('undoes the latest eligible analyst patch once from relation details [R7][F2]', async () => {
    const patch = makeDecision({ object_type: 'relation', object_id: 'r-1', action: 'patch_relation' });
    const undoDecision = vi.fn().mockResolvedValue(true);
    useWorkbenchStore.setState({
      undoDecision,
      decisions: [
        { ...patch, id: 'policy', actor: 'policy', created_at_ts: end + 3 },
        { ...patch, id: 'stale', created_at_ts: end + 2, undo: { eligible: false, reason: 'target_changed' } },
        { ...patch, id: 'times', created_at_ts: end + 1, action: 'patch_relation_times' },
      ],
    });
    openRelation();
    const { rerender } = render(<RightInspector />);
    expect(screen.queryByRole('button', { name: '撤销' })).not.toBeInTheDocument();
    act(() => useWorkbenchStore.setState(state => ({ decisions: [...state.decisions, patch] })));
    rerender(<RightInspector readOnly />);
    expect(screen.queryByRole('button', { name: '撤销' })).not.toBeInTheDocument();
    rerender(<RightInspector />);
    const undo = button('撤销');
    fireEvent.click(undo);
    fireEvent.click(undo);
    await waitFor(() => expect(undo).not.toBeInTheDocument());
    expect(undoDecision).toHaveBeenCalledExactlyOnceWith(patch.id);
  });

  it('shows the relation visibility notice below the fixed summary [F2][09]', () => {
    const relation = makeRelation({ hidden: true });
    setSnapshot(makeSnapshot({ relations: [relation] }));
    openRelation();
    render(<RightInspector />);

    const hero = screen.getByRole('heading', { name: relation.statement! }).closest('header')!;
    const notice = screen.getByText('该关系已隐藏。').closest('section');
    expect(hero.nextElementSibling).toBe(notice);
    expect(notice?.nextElementSibling).toContainElement(screen.getByText('有效时间区间'));
    expect(notice?.nextElementSibling?.nextElementSibling).toBe(screen.getByRole('region', { name: '来源记录' }));
  });

  it('shows only open review links in the relation detail and leaves conflict checks to the canvas [F4]', () => {
    const conflict = makeReview({ id: 'conflict' });
    const converted = makeReview({ id: 'converted', reason: '' });
    const timeline = proposal();
    const closed = makeReview({ id: 'closed', status: 'resolved', reason: '已处理的冲突' });
    const base = makeSnapshot();
    setSnapshot({
      ...base,
      relations: [makeRelation({
        open_review_ids: [conflict.id, converted.id, timeline.id, closed.id], has_open_conflict: true, has_open_timeline_proposal: true,
      }), base.relations[1]],
      reviews: [conflict, converted, timeline, closed],
    });
    openRelation();
    render(<RightInspector />);

    const reviews = within(screen.getByRole('region', { name: '关联复核' }));
    const conflictLink = reviews.getByRole('button', { name: `主张冲突 · ${conflict.reason}` });
    expect(conflictLink).toBeVisible();
    expect(reviews.getByRole('button', { name: `结束时间提议 · ${timeline.reason}` })).toBeVisible();
    expect(reviews.getAllByRole('button')).toHaveLength(4);
    expect(reviews.queryByText(closed.reason, { exact: false })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '检查冲突' })).not.toBeInTheDocument();
    fireEvent.click(conflictLink);
    expect(screen.getByRole('heading', { name: '主张冲突' })).toBeVisible();
    fireEvent.click(historyButton('后退'));
    const linkedReviews = within(screen.getByRole('region', { name: '关联复核' }));
    fireEvent.click(linkedReviews.getByRole('button', { name: '主张冲突' }));
    const detail = screen.getByRole('region', { name: '主张冲突' });
    expect(detail.querySelector(':scope > p')).not.toBeInTheDocument();
  });

  it('shows relation type and structured axes, merged endpoints, provenance, lineage, and open review links [F2][09]', () => {
    const base = makeSnapshot();
    const [entity, ...others] = base.entities;
    const relation = makeRelation({
      raw_from_entity: 'member-a', modality: 'denied', verification_state: 'verified', confidence: null,
      invalid_at_ts: end, valid_at_inferred: true, valid_at_ts: null, evidence_deleted: true,
      open_review_ids: ['conflict', 'review-2'], has_open_conflict: true, has_open_timeline_proposal: true,
      derived_from: [{ kind: 'relation', id: 'r-2' }, { kind: 'source', id: source.id }, { kind: 'source', id: 'gone' }],
    });
    setSnapshot({
      ...base, entities: [{ ...entity, display_name: '张总', merged_members: [{ id: 'member-a', name: '老张', type: 'Person', merge_id: 'm1' }] }, ...others],
      relations: [relation, base.relations[1]], reviews: [makeReview({ id: 'conflict' }), proposal()],
    });
    useWorkbenchStore.setState({ asOfTs: end });
    openRelation();
    render(<RightInspector readOnly />);

    expect(screen.getByText('老张', { exact: false })).toBeVisible();
    expect(button('张总')).toBeVisible();
    const typeBadge = screen.getByText('归属与任职');
    expect(typeBadge).toBeVisible();
    expect(typeBadge.querySelector('[aria-hidden="true"]')).toHaveStyle({
      backgroundColor: relationColor(relation.relation_type),
    });
    const endpoints = screen.getByLabelText('关系端点');
    expect(endpoints).toHaveTextContent(/张总\s*（老张）.*→ 担任 →.*星辰科技/);
    expect(endpoints).toContainElement(button('张总'));
    const header = typeBadge.closest('header')!;
    for (const label of ['已证实', '自动', '否认', '推算', '主张冲突', '结束时间提议']) {
      expect(within(header).getByText(label, { exact: true })).toBeVisible();
    }
    const metadata = screen.getByText('陈述方', { selector: 'dl > dt' }).closest('dl')!;
    for (const [label, value] of [
      ['陈述方', '官方公告'],
      ['有效时间区间', `${formatTimestamp(start, base.case.timezone)} → ${formatTimestamp(end, base.case.timezone)}`],
    ] as const) {
      const definition = within(metadata).getByText(label, { selector: 'dt' }).nextElementSibling;
      expect(definition?.tagName).toBe('DD');
      expect(definition).toHaveTextContent(value);
    }
    expect(within(metadata).queryByText(/置信度|证据强度/)).not.toBeInTheDocument();
    const records = within(screen.getByRole('region', { name: '来源记录' }));
    expect(records.getByText('证据强度')).toBeVisible();
    expect(records.getByText('—', { exact: true })).toBeVisible();
    expect(records.getByText('暂无书面信源')).toBeVisible();
    expect(screen.queryByText('人工核实 · 无信源摘录')).not.toBeInTheDocument();
    expect(screen.getByText('≈')).toBeVisible();
    expect(screen.getByText('历史阶段')).toBeVisible();
    expect(screen.queryByText('原信源已删 · 需补证')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '检查冲突' })).not.toBeInTheDocument();
    expect(screen.getByText(evidence.excerpt)).toBeVisible();
    const lineage = within(screen.getByRole('region', { name: '衍生依据' }));
    fireEvent.click(lineage.getByRole('heading', { name: '衍生依据' }));
    expect(lineage.getByText('引用对象已不可用')).toBeVisible();
    expect(lineage.getByRole('button', { name: source.title })).toBeVisible();
    expect(useWorkbenchStore.getState().loadEvidenceForRelation).toHaveBeenCalledWith(relation.id);
    fireEvent.click(button('结束时间提议 · 后续公告提出关系结束'));
    expect(screen.getByRole('heading', { name: '结束时间提议' })).toBeVisible();
    expect(useWorkbenchStore.getState().asOfTs).toBe(end);
    expect(screen.queryByRole('button', { name: '批准结束' })).not.toBeInTheDocument();
  });

  it.each([
    ['stated', 1, 'high', '高', '基于 T1 信源'],
    ['planned', 1, 'medium', '中', '基于 T1 信源 · 计划降档'],
    ['suspected', 2, 'low', '低', '基于 T2 信源 · 疑似降档'],
    ['denied', null, 'low', '低', '自动派生'],
  ] as const)('explains automatic evidence strength for %s claims [F2][05][09]', (modality, tier, confidence, value, reason) => {
    setSnapshot(makeSnapshot({ relations: [makeRelation({ modality, best_source_tier: tier, confidence })] }));
    openRelation();
    render(<RightInspector readOnly />);
    const records = within(screen.getByRole('region', { name: '来源记录' }));
    expect(records.getByText('证据强度')).toBeVisible();
    expect(records.getByText(value, { exact: true })).toBeVisible();
    expect(records.getByText(reason)).toBeVisible();
  });

  it('keeps attributes read-only in the relation detail and sends independent versioned edits through the dialog', async () => {
    const patchRelation = vi.fn().mockResolvedValue({ version: 4 });
    const relation = makeRelation({ origin: 'manual', verification_origin: 'manual', confidence: 'high', confidence_origin: 'manual', tags: ['已核对'] });
    setSnapshot(makeSnapshot({ relations: [relation] }));
    useWorkbenchStore.setState({ patchRelation });
    openRelation();
    render(<EditableInspector />);
    const detail = within(screen.getByRole('region', { name: '详情' }));
    expect(detail.getByRole('heading', { name: relation.statement! })).toBeVisible();
    fireEvent.click(detail.getByRole('heading', { name: '关系标签' }));
    expect(detail.getByRole('group', { name: '关系标签' })).toHaveTextContent('已核对');
    const records = within(detail.getByRole('region', { name: '来源记录' }));
    expect(records.getByText('证据强度')).toBeVisible();
    expect(records.getByText('高')).toBeVisible();
    expect(records.getByText('历史人工设定')).toBeVisible();
    expect(detail.queryByRole('combobox')).not.toBeInTheDocument();
    expect(detail.queryByRole('textbox')).not.toBeInTheDocument();
    expect(detail.queryByRole('button', { name: /^(关系陈述|修改事件时间|编辑标签)$/ })).not.toBeInTheDocument();
    expect(detail.queryByRole('button', { name: '隐藏关系' })).not.toBeInTheDocument();

    for (const [label, value, patch] of [
      ['核实状态', 'refuted', { verification_state: 'refuted' }],
      ['关系陈述', '更新陈述', { statement: '更新陈述' }],
    ] as const) {
      fireEvent.click(button('编辑关系'));
      const dialog = within(screen.getByRole('dialog', { name: '编辑关系' }));
      expect(dialog.queryAllByLabelText(/置信度|证据强度/)).toHaveLength(0);
      fireEvent.change(dialog.getByLabelText(label), { target: { value } });
      await saveDialog();
      expect(patchRelation).toHaveBeenLastCalledWith('case-1', 'r-1', { version: 7, ...patch });
    }
  });

  it('keeps the statement draft and latest statement across snapshot drift and a 409 [F2]', async () => {
    const patchRelation = vi.fn().mockRejectedValueOnce(new ApiError(409, 'stale_version', 'changed'))
      .mockResolvedValue({ version: 10 });
    const snapshot = makeSnapshot();
    useWorkbenchStore.setState({ snapshot, patchRelation });
    openRelation();
    render(<EditableInspector />);
    fireEvent.click(button('编辑关系'));
    const field = screen.getByRole('textbox', { name: '关系陈述' });
    const save = button('保存');
    fireEvent.change(field, { target: { value: '本地陈述草稿' } });
    const updateStatement = (version: number, statement: string) => act(() => setSnapshot({
      ...snapshot, version, relations: [{ ...snapshot.relations[0], version, statement }, snapshot.relations[1]],
    }));
    updateStatement(8, '其他分析员的陈述');
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(patchRelation).not.toHaveBeenCalled();
    expect(field).toHaveValue('本地陈述草稿');
    expect(screen.getByText('当前陈述 · 其他分析员的陈述')).toBeVisible();
    fireEvent.click(button('按当前版本继续编辑'));
    fireEvent.click(save);
    expect(await screen.findByRole('button', { name: '刷新最新关系' })).toBeVisible();
    expect(patchRelation).toHaveBeenCalledExactlyOnceWith('case-1', 'r-1', { statement: '本地陈述草稿', version: 8 });
    expect(field).toHaveValue('本地陈述草稿');
    updateStatement(9, '再次更新的陈述');
    expect(screen.getByText('当前陈述 · 再次更新的陈述')).toBeVisible();
    fireEvent.click(button('按当前版本继续编辑'));
    await saveDialog();
    expect(patchRelation).toHaveBeenLastCalledWith('case-1', 'r-1', { statement: '本地陈述草稿', version: 9 });
  });

  it('pins and restores automatic verification [F2][F4][09]', async () => {
    const patchRelation = vi.fn().mockResolvedValue({ version: 4 });
    const relation = makeRelation({ verification_state: 'verified', verification_origin: 'auto', confidence: 'high', confidence_origin: 'auto' });
    useWorkbenchStore.setState({ snapshot: makeSnapshot({ relations: [relation] }), patchRelation });
    openRelation();
    render(<EditableInspector />);
    for (const origin of ['auto', 'manual'] as const) {
      const automatic = origin === 'auto';
      act(() => setSnapshot(makeSnapshot({ relations: [{ ...relation, verification_origin: origin }] })));
      fireEvent.click(button('编辑关系'));
      const group = within(screen.getByRole('group', { name: '核实状态判定方式' }));
      const autoBtn = group.getByRole('button', { name: '恢复自动核实' });
      const manualBtn = group.getByRole('button', { name: '固定当前状态' });
      const select = screen.getByLabelText('核实状态', { selector: 'select' });
      expect(autoBtn).toHaveAttribute('aria-pressed', String(automatic));
      expect(manualBtn).toHaveAttribute('aria-pressed', String(!automatic));
      expect(select).toHaveProperty('disabled', automatic);
      expect(within(select).getAllByRole('option')).toHaveLength(3);
      expect(select).toHaveValue('verified');
      fireEvent.click(automatic ? manualBtn : autoBtn);
      expect(autoBtn).toHaveAttribute('aria-pressed', String(!automatic));
      expect(manualBtn).toHaveAttribute('aria-pressed', String(automatic));
      expect(select).toHaveProperty('disabled', !automatic);
      expect(select).toHaveValue('verified');
      await saveDialog();
      expect(patchRelation).toHaveBeenLastCalledWith('case-1', relation.id, {
        version: 7, verification_state: automatic ? 'verified' : null,
      });
    }
  });

  it('shows unsourced manual verification separately from evidence strength in relation details [F2][F4]', () => {
    const review = makeReview({ id: 'review-1', conflict_relation_ids: ['r-1', 'r-2'] });
    const snapshot = makeSnapshot({ reviews: [review] });
    snapshot.relations[0] = makeRelation({ verification_state: 'verified', verification_origin: 'manual',
      confidence: 'high', confidence_origin: 'manual', evidence_count: 0, evidences: [] });
    setSnapshot(snapshot);
    openRelation();
    render(<RightInspector readOnly />);
    const verification = screen.getByRole('heading', { name: snapshot.relations[0].statement! }).closest('header')!;
    expect(within(verification).getByText('人工核实 · 无信源摘录')).toBeVisible();
    const records = within(screen.getByRole('region', { name: '来源记录' }));
    expect(records.getByText('高')).toBeVisible();
    expect(records.queryByText('人工核实 · 无信源摘录')).not.toBeInTheDocument();
    act(() => useWorkbenchStore.getState().navigateInspector({ kind: 'review', id: review.id }));
    expect(screen.getByText('人工核实 · 无信源摘录')).toBeVisible();
    expect(screen.getByText('证据强度 · 高')).toBeVisible();
  });

  it('shows the original analyst record alongside source excerpts and updates the unsourced badges [F2]', () => {
    const relation = makeRelation({ verification_state: 'unverified', is_unsourced_hypothesis: true,
      evidence_count: 0, evidences: [], best_source_tier: null, analyst_record: {
        id: 'analyst-1', record_kind: 'analyst_record', statement: '原始主张', modality: 'suspected',
        note: '现场观察，尚待核对', created_at_ts: start,
      },
    });
    const snapshot = makeSnapshot({ relations: [relation] });
    setSnapshot(snapshot);
    openRelation();
    render(<RightInspector readOnly />);
    const records = within(screen.getByRole('region', { name: '来源记录' }));
    expect(screen.getByText('人工猜想', { exact: true })).toBeVisible();
    expect(records.getByRole('heading', { name: '信源摘录' })).toBeVisible();
    expect(records.getByRole('heading', { name: '调查员记录' })).toBeVisible();
    expect(records.getByText('原始主张')).toBeVisible();
    expect(records.getByText('主张口径 · 疑似')).toBeVisible();
    expect(records.getByText('现场观察，尚待核对')).toBeVisible();
    expect(records.getByText(formatTimestamp(start, snapshot.case.timezone))).toBeVisible();

    act(() => setSnapshot({ ...snapshot, version: 4, relations: [{
      ...relation, is_unsourced_hypothesis: false, evidence_count: 1, evidences: [evidence],
    }] }));
    expect(screen.queryByText('人工猜想', { exact: true })).not.toBeInTheDocument();
    expect(records.getByText('原始主张')).toBeVisible();
    expect(records.getByText(evidence.excerpt)).toBeVisible();
    fireEvent.click(records.getByRole('button', { name: source.title }));
    expect(screen.getByRole('heading', { name: source.title })).toBeVisible();
  });

  it('keeps tag drafts across new relation revisions and saves after explicit confirmation', async () => {
    const patchRelation = vi.fn().mockResolvedValue({ version: 4 });
    const snap = makeSnapshot();
    useWorkbenchStore.setState({ patchRelation });
    openRelation();
    render(<EditableInspector />);
    fireEvent.click(button('编辑关系'));
    fireEvent.change(screen.getByRole('textbox', { name: '新标签' }), { target: { value: '原始公告' } });
    act(() => setSnapshot({ ...snap, version: 4, relations: [makeRelation({ version: 8, tags: ['现有标签'] })] }));
    expect(screen.getByText('当前标签 · 现有标签')).toBeVisible();
    expect(button('保存')).toBeDisabled();
    expect(screen.getByRole('textbox', { name: '新标签' })).toHaveValue('原始公告');
    fireEvent.click(button('按当前版本继续编辑'));
    await saveDialog();
    await waitFor(() => expect(patchRelation).toHaveBeenCalledExactlyOnceWith('case-1', 'r-1', { version: 8, tags: ['原始公告'] }));
  });

  it('confirms an inferred start without truncating milliseconds and offers time undo', async () => {
    const patchRelationTimes = vi.fn().mockResolvedValue({ version: 4, decision_id: 'time-1' });
    const undoDecision = vi.fn().mockResolvedValue(true);
    setSnapshot(makeSnapshot({ relations: [makeRelation({ valid_at_ts: null, valid_at_inferred: true })] }));
    useWorkbenchStore.setState({ patchRelationTimes, undoDecision });
    openRelation();
    render(<EditableInspector />);
    fireEvent.click(button('编辑关系'));
    fireEvent.click(screen.getByRole('checkbox', { name: '确认为明确时间' }));
    fireEvent.click(button('保存'));
    await waitFor(() => expect(patchRelationTimes).toHaveBeenCalledExactlyOnceWith('case-1', 'r-1', { version: 7, valid_at_ts: start }));
    act(() => useWorkbenchStore.setState({ decisions: [makeDecision({ id: 'time-1', object_type: 'relation', object_id: 'r-1', action: 'patch_relation_times' })] }));
    fireEvent.click(await screen.findByRole('button', { name: '撤销本次时间修改' }));
    await waitFor(() => expect(undoDecision).toHaveBeenCalledExactlyOnceWith('time-1'));
  });

  it('offers the saved manual edit for undo only when the decision history reports it eligible', async () => {
    const relation = makeRelation();
    const edited = makeDecision({ id: 'edit-1', object_type: 'relation', object_id: relation.id, action: 'patch_relation' });
    const patchRelation = vi.fn().mockResolvedValue({ version: 4, decision_id: edited.id });
    const undoDecision = vi.fn().mockResolvedValue(true);
    useWorkbenchStore.setState({ patchRelation, undoDecision });
    openRelation();
    render(<EditableInspector />);
    fireEvent.click(button('编辑关系'));
    fireEvent.change(screen.getByRole('textbox', { name: '关系陈述' }), { target: { value: '修订后的陈述' } });
    fireEvent.click(button('保存'));
    await waitFor(() => expect(patchRelation).toHaveBeenCalledTimes(1));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.queryByRole('button', { name: /^撤销$/ })).not.toBeInTheDocument();
    act(() => useWorkbenchStore.setState({ decisions: [edited] }));
    fireEvent.click(await dialog.findByRole('button', { name: /^撤销$/ }));
    await waitFor(() => expect(undoDecision).toHaveBeenCalledExactlyOnceWith(edited.id));
  });

  it('preserves time drafts across revisions and rejects an invalid half-open interval', async () => {
    const patchRelationTimes = vi.fn().mockResolvedValue({ version: 5, decision_id: null });
    const relation = makeRelation({ invalid_at_ts: end });
    const snap = makeSnapshot({ relations: [relation] });
    setSnapshot(snap);
    useWorkbenchStore.setState({ patchRelationTimes });
    openRelation();
    render(<EditableInspector />);
    fireEvent.click(button('编辑关系'));
    const input = screen.getByLabelText('结束时间（Asia/Shanghai）');
    const invalid = formatCaseLocalDateTimeInput(start - 60_000, snap.case.timezone);
    fireEvent.change(input, { target: { value: invalid } });
    fireEvent.click(button('保存'));
    expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent('结束时间必须晚于开始时间');
    expect(patchRelationTimes).not.toHaveBeenCalled();
    const revisedEnd = '2024-01-01T12:00';
    fireEvent.change(input, { target: { value: revisedEnd } });
    act(() => setSnapshot({ ...snap, version: 4, relations: [{ ...relation, version: 8, invalid_at_ts: null }] }));
    expect(button('保存')).toBeDisabled();
    expect(input).toHaveValue(revisedEnd);
    fireEvent.click(button('按当前版本继续编辑'));
    fireEvent.click(button('保存'));
    await waitFor(() => expect(patchRelationTimes).toHaveBeenCalledExactlyOnceWith('case-1', 'r-1', {
      version: 8, invalid_at_ts: Date.UTC(2024, 0, 1, 4),
    }));
  });
});

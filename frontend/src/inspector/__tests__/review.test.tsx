import { start, end, evidence, makeCaseInfo, makeRelation, makeSnapshot, makeDecision, proposal, setSnapshot, button, stanceButton, historyButton } from './harness';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { makeReview } from '../../api/__tests__/fixtures';
import type { Relation } from '../../api/types';
import { formatCaseLocalDateTimeInput } from '../../engine/temporal';
import { useWorkbenchStore } from '../../store/workbenchStore';
import { latestUndoableDecision } from '../policyUndo';
import { TopBar } from '../../panels/TopBar';
import { RightInspector } from '../RightInspector';
import { compareReviewMembers } from '../../review/reviewDiff';
import { Toast } from '../../components/ui/Toast';

describe('review comparison [F4]', () => {
  it.each([
    [{ statement: '另一则陈述' }, 'statement'],
    [{ modality: 'planned' }, 'modality'],
    [{ best_source_tier: 2 }, 'source'],
    [{ invalid_at_ts: end }, 'interval'],
    [{ evidence_count: 2 }, 'evidence'],
  ] satisfies [Partial<Relation>, string][])('highlights only the changed comparison field %j', (change, field) => {
    const left = makeRelation();
    const right = makeRelation(change);
    const difference = compareReviewMembers(left, right, left.evidences, right.evidences, left.asserted_by, right.asserted_by);
    expect(Object.entries(difference).filter(([, differs]) => differs).map(([name]) => name)).toEqual([field]);
  });

  it('highlights source times and excerpt wording, and ignores evidence order', () => {
    const left = makeRelation();
    const other = { ...evidence, id: 'e-2', excerpt: '另有摘录' };
    expect(compareReviewMembers(left, left, [evidence, other], [other, evidence], '甲', '甲'))
      .toEqual({ statement: false, modality: false, attribution: false, source: false, interval: false, evidence: false });
    expect(compareReviewMembers(left, left, [evidence], [{ ...other, reference_time_ts: end }], '甲', '乙'))
      .toEqual({ statement: false, modality: false, attribution: true, source: true, interval: false, evidence: true });
  });
});

describe('RightInspector v2 [F2][F4][F5][F6]', () => {
  it('distinguishes a pending trigger excerpt from one absent in the pinned evidence response [F4]', async () => {
    const review = proposal({ trigger_relation_id: null, trigger_evidence_id: evidence.id });
    let complete!: () => void;
    const loadEvidenceForRelation = vi.fn(async () => {
      await new Promise<void>(resolve => { complete = resolve; });
      useWorkbenchStore.setState({ evidenceByRelationId: { 'r-1': { relation_id: 'r-1', evidences: [] } } });
    });
    useWorkbenchStore.setState({ snapshot: makeSnapshot({ reviews: [review] }), activeReviewId: review.id, loadEvidenceForRelation });
    render(<RightInspector />);
    expect(screen.getByRole('heading', { name: '触发证据' })).toBeVisible();
    expect(screen.queryByText('引用证据暂不可用')).not.toBeInTheDocument();
    await act(async () => complete());
    expect(screen.queryByRole('heading', { name: '触发证据' })).not.toBeInTheDocument();
    expect(screen.getByText('引用证据暂不可用')).toBeVisible();
    expect(loadEvidenceForRelation).toHaveBeenCalledExactlyOnceWith('r-1');
  });

  it('keeps the selection on evidence-only updates and sends the new CAS revision [F4]', async () => {
    const review = makeReview({ id: 'review-1' });
    const snapshot = makeSnapshot({ reviews: [review] });
    const resolveReview = vi.fn().mockResolvedValue(null);
    useWorkbenchStore.setState({ snapshot, resolveReview, activeReviewId: review.id });
    render(<RightInspector />);
    const [left, right] = snapshot.relations;
    fireEvent.click(stanceButton(left.statement!, '采纳'));
    act(() => setSnapshot({ ...snapshot, version: 4, relations: [
      left, { ...right, version: 8, evidence_count: 2,
        evidences: [...right.evidences, { ...evidence, id: 'new-evidence' }], best_source_tier: 2, confidence: 'medium' },
    ] }));
    expect(screen.getByText('新增 1 条证据，已保留当前选择。')).toBeVisible();
    expect(stanceButton(left.statement!, '采纳')).toHaveAttribute('aria-checked', 'true');
    expect(button('确认裁决')).toBeEnabled();
    fireEvent.click(button('确认裁决'));
    await waitFor(() => expect(resolveReview).toHaveBeenCalledExactlyOnceWith(review.id, {
      action: 'adjudicate', version: review.version, verification_states: { 'r-1': 'verified', 'r-2': 'refuted' },
      expected_target_versions: { 'r-1': 7, 'r-2': 8 },
    }));
  });

  it('keeps details closed when a pending review finishes after the analyst leaves the panel [F4]', async () => {
    const review = makeReview({ id: 'review-1' });
    const next = proposal();
    const snapshot = makeSnapshot({ reviews: [review, next] });
    let complete!: () => void;
    const resolveReview = vi.fn(async () => {
      await new Promise<void>(resolve => { complete = resolve; });
      setSnapshot({ ...snapshot, version: 4, reviews: [{ ...review, version: 2, status: 'resolved' }, next] });
      return { version: 4, decision_id: 'decision-1' };
    });
    useWorkbenchStore.setState({ snapshot, activeReviewId: review.id, resolveReview });
    render(<RightInspector onClose={() => useWorkbenchStore.getState().toggleRightPanel()} />);
    fireEvent.click(stanceButton(snapshot.relations[0].statement!, '采纳'));
    fireEvent.click(button('确认裁决'));
    fireEvent.click(button('关闭详情'));
    expect(useWorkbenchStore.getState().rightPanelOpen).toBe(false);
    await act(async () => complete());
    expect(useWorkbenchStore.getState().rightPanelOpen).toBe(false);
    expect(useWorkbenchStore.getState().activeReviewId).toBe(review.id);
    expect(useWorkbenchStore.getState().reviewsById[review.id].status).toBe('resolved');
  });

  it('moves choices by arrow in a member card and shares undo between toast and history [F4]', async () => {
    const review = makeReview({ id: 'review-1' });
    const snapshot = makeSnapshot({ reviews: [review] });
    const undoDecision = vi.fn().mockResolvedValue(true);
    const resolveReview = vi.fn(async () => {
      setSnapshot({ ...snapshot, reviews: [{ ...review, status: 'resolved' }, proposal()] });
      useWorkbenchStore.setState({ decisions: [makeDecision()] });
      useWorkbenchStore.getState().pushToast({ level: 'success', text: '已保存复核结果' });
      return { version: 4, decision_id: 'decision-1' };
    });
    useWorkbenchStore.setState({ snapshot, resolveReview, undoDecision, activeReviewId: review.id });
    function Notices() {
      return <Toast toasts={useWorkbenchStore(state => state.toasts)} onDismiss={useWorkbenchStore.getState().dismissToast} />;
    }
    render(<><RightInspector /><Notices /></>);
    const [left, right] = snapshot.relations;
    const leftAccept = stanceButton(left.statement!, '采纳');
    const leftRefute = stanceButton(left.statement!, '证伪');
    fireEvent.click(leftAccept);
    fireEvent.keyDown(leftAccept, { key: 'ArrowRight' });
    expect(leftRefute).toHaveFocus();
    expect(leftRefute).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(stanceButton(right.statement!, '采纳'));
    fireEvent.click(button('确认裁决'));
    const toastUndo = await screen.findByRole('button', { name: '撤销' });
    expect(screen.getAllByTestId('toast-success')).toHaveLength(1);
    fireEvent.click(historyButton('后退'));
    const historyUndo = button('撤销本次裁决');
    fireEvent.click(toastUndo);
    fireEvent.click(historyUndo);
    await waitFor(() => expect(undoDecision).toHaveBeenCalledExactlyOnceWith('decision-1'));
    await waitFor(() => expect(screen.queryByRole('button', { name: '撤销本次裁决' })).not.toBeInTheDocument());
    expect(screen.getByText('已撤销')).toBeVisible();
  });

  it.each([
    ['already_undone', '已撤销'], ['irreversible', '此操作不可逆'],
    ['target_changed', '相关对象后来有修改'], ['target_missing', '相关对象已不存在'],
    ['legacy_incompatible', '旧记录与当前规则不兼容'],
  ] as const)('renders the server undo reason %s in history [F4]', (reason, message) => {
    const review = makeReview({ id: 'review-1', status: 'resolved' });
    useWorkbenchStore.setState({ snapshot: makeSnapshot({ reviews: [review] }), activeReviewId: review.id,
      decisions: [makeDecision({ undo: { eligible: false, reason } })] });
    render(<RightInspector />);
    const history = within(screen.getByRole('region', { name: '复核历史' }));
    expect(history.getByText('不可撤销 ·')).toBeVisible();
    expect(history.getByText(message)).toBeVisible();
    expect(history.queryByRole('button', { name: '撤销本次裁决' })).not.toBeInTheDocument();
  });

  it.each([
    { kind: 'timeline_proposal', action: 'undo:approve', label: '撤销批准结束', before: null },
    { kind: 'conflict', action: 'undo:adjudicate', label: '撤销按时间接替裁决',
      before: { relations: { 'r-1': { invalid_at_ts: end } } } },
    { kind: 'conflict', action: 'undo:dismiss', label: '撤销关闭复核', before: null },
    { kind: 'conflict', action: 'undo:legacy_review_action', label: '撤销操作', before: null },
  ] as const)('labels $action in review history and recent activity [F4]', ({ kind, action, label, before }) => {
    const review = kind === 'timeline_proposal' ? proposal() : makeReview({ id: 'review-1' });
    const inverse = makeDecision({
      id: 'internal-inverse-id', object_id: review.id, action, before, note: null,
      caused_by_decision_id: 'internal-original-id', undo: { eligible: false, reason: 'irreversible' },
    });
    useWorkbenchStore.setState({ snapshot: makeSnapshot({ reviews: [review] }), decisions: [inverse] });
    render(<RightInspector />);

    const recent = within(screen.getByRole('region', { name: '近期操作' })).getByRole('listitem');
    expect(recent).toHaveTextContent(label);
    expect(recent).not.toHaveTextContent(/internal-|undo:/);
    act(() => useWorkbenchStore.getState().selectReview(review.id));
    const history = within(screen.getByRole('region', { name: '复核历史' })).getByRole('listitem');
    expect(history).toHaveTextContent(label);
    expect(history).toHaveTextContent('不可撤销 · 此操作不可逆');
    expect(history).not.toHaveTextContent(/internal-|undo:/);
    expect(within(history).queryByRole('button', { name: '撤销本次裁决' })).not.toBeInTheDocument();
  });

  it('identifies relation edit undo in recent case activity [F4]', () => {
    const inverse = makeDecision({
      object_type: 'relation', object_id: 'r-1', action: 'undo:patch_relation', note: null,
      undo: { eligible: false, reason: 'irreversible' },
    });
    useWorkbenchStore.setState({ decisions: [inverse] });
    render(<RightInspector />);
    const recent = within(screen.getByRole('region', { name: '近期操作' })).getByRole('listitem');
    expect(recent).toHaveTextContent('撤销修改关系');
  });

  it('compares hidden conflict members, advances on close, and undoes the owning decision once', async () => {
    const review = makeReview({ id: 'review-1', suggested_winner_id: 'r-1', version: 9 });
    const snap = makeSnapshot({ reviews: [review, review, proposal()] });
    snap.relations[1] = { ...snap.relations[1], hidden: true };
    const resolveReview = vi.fn(async () => {
      setSnapshot({ ...snap, reviews: [{ ...review, status: 'resolved', version: 10 }, proposal()] });
      useWorkbenchStore.setState({ decisions: [makeDecision()] });
      return { version: 4, decision_id: 'decision-1' };
    });
    const undoDecision = vi.fn(async () => {
      useWorkbenchStore.setState({ decisions: [makeDecision({ undone: true })] });
      return true;
    });
    useWorkbenchStore.setState({ snapshot: snap, asOfTs: end, resolveReview, undoDecision });
    render(<>
      <TopBar navigate={vi.fn()} onOpenSettings={vi.fn()} onTogglePreview={vi.fn()} />
      <RightInspector />
    </>);
    fireEvent.click(button('待复核 2'));
    expect(screen.getByText('第 1 / 2 条')).toBeVisible();
    expect(screen.getByText('建议保留')).toBeVisible();
    expect(button('星辰科技与林芳曾有合作 · 已隐藏')).toBeVisible();
    expect(useWorkbenchStore.getState().asOfTs).toBe(end);
    const accept = stanceButton(snap.relations[0].statement!, '采纳');
    const refute = stanceButton(snap.relations[1].statement!, '证伪');
    expect(accept).toHaveAttribute('aria-checked', 'false');
    expect(refute).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText('请在上方卡片为每条关系选择「采纳」或「证伪」')).toBeVisible();
    expect(button('确认裁决')).toBeDisabled();
    fireEvent.click(accept);
    expect(accept).toHaveAttribute('aria-checked', 'true');
    expect(refute).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('将设为：1 条核实 · 1 条证伪')).toBeVisible();
    expect(screen.getByText(`${snap.relations[0].statement} → 已证实（人工）`)).toBeVisible();
    expect(screen.getByText(`${snap.relations[1].statement} → 已证伪（人工）`)).toBeVisible();
    expect(screen.getByText(/自动规则不再覆盖.*可从复核历史撤销/)).toBeVisible();
    expect(button('确认裁决')).toBeEnabled();
    fireEvent.change(screen.getByRole('textbox', { name: '处理说明（选填）' }), { target: { value: '  采信公告  ' } });
    fireEvent.click(button('确认裁决'));
    await waitFor(() => expect(screen.getByRole('heading', { name: '结束时间提议' })).toBeVisible());
    expect(screen.getByText('本次已处理 1 条')).toBeVisible();
    expect(resolveReview).toHaveBeenCalledExactlyOnceWith(review.id, {
      action: 'adjudicate', version: 9, note: '采信公告', verification_states: { 'r-1': 'verified', 'r-2': 'refuted' },
      expected_target_versions: { 'r-1': 7, 'r-2': 7 },
    });
    fireEvent.click(historyButton('后退'));
    fireEvent.click(button('撤销本次裁决'));
    await waitFor(() => expect(undoDecision).toHaveBeenCalledExactlyOnceWith('decision-1'));
    expect(screen.queryByRole('button', { name: '撤销本次裁决' })).not.toBeInTheDocument();
  });

  it('loads owning decisions outside the recent case activity window', async () => {
    const review = makeReview({ id: 'review-1', status: 'resolved' });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify([makeDecision()])));
    vi.stubGlobal('fetch', fetchMock);
    useWorkbenchStore.setState({
      snapshot: makeSnapshot({ reviews: [review] }), activeReviewId: review.id,
      decisions: Array.from({ length: 30 }, (_, index) => makeDecision({
        id: 'newer-' + index, object_id: 'another-review',
      })),
    });
    render(<RightInspector />);
    expect(await screen.findByRole('button', { name: '撤销本次裁决' })).toBeVisible();
    expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/decisions\?object_type=review&object_id=review-1$/), undefined);
  });

  it.each([
    ['采纳', '全部核实（共存）', { 'r-1': 'verified', 'r-2': 'verified' }],
    ['证伪', '全部证伪', { 'r-1': 'refuted', 'r-2': 'refuted' }],
  ] as const)('maps both %s stances to canonical adjudication', async (stance, outcome, states) => {
    const review = makeReview({ id: 'review-1' });
    const resolveReview = vi.fn().mockResolvedValue({ version: 4, decision_id: 'd1' });
    const snapshot = makeSnapshot({ reviews: [review] });
    useWorkbenchStore.setState({ snapshot, resolveReview, activeReviewId: review.id });
    render(<RightInspector />);
    const note = screen.getByRole('textbox', { name: '处理说明（选填）' });
    fireEvent.change(note, { target: { value: '核对独立证据' } });
    expect(button('确认裁决')).toBeDisabled();
    fireEvent.click(stanceButton(snapshot.relations[0].statement!, stance));
    if (stance === '证伪') expect(button('确认裁决')).toBeDisabled();
    fireEvent.click(stanceButton(snapshot.relations[1].statement!, stance));
    expect(screen.getByText('将设为：' + outcome)).toBeVisible();
    fireEvent.click(button('确认裁决'));
    await waitFor(() => expect(resolveReview).toHaveBeenCalledExactlyOnceWith(review.id, {
      version: 1, note: '核对独立证据', action: 'adjudicate', verification_states: states,
      expected_target_versions: { 'r-1': 7, 'r-2': 7 },
    }));
    await waitFor(() => expect(note).toHaveValue(''));
  });

  it('requires individual choices after ordinary acceptance in a three-member conflict [F4]', async () => {
    const review = makeReview({ id: 'review-1', conflict_relation_ids: ['r-1', 'r-2', 'r-3'] });
    const snapshot = makeSnapshot({ reviews: [review] });
    const third = makeRelation({ id: 'r-3', statement: '张伟担任技术顾问' });
    snapshot.relations.push(third);
    const [first, second] = snapshot.relations;
    const resolveReview = vi.fn().mockResolvedValue(null);
    useWorkbenchStore.setState({ snapshot, resolveReview, activeReviewId: review.id });
    render(<RightInspector />);

    const confirm = button('确认裁决');
    fireEvent.click(stanceButton(first.statement!, '采纳'));
    for (const peer of [second, third]) {
      expect(stanceButton(peer.statement!, '采纳')).toHaveAttribute('aria-checked', 'false');
      expect(stanceButton(peer.statement!, '证伪')).toHaveAttribute('aria-checked', 'false');
    }
    expect(confirm).toBeDisabled();
    fireEvent.click(stanceButton(second.statement!, '证伪'));
    expect(confirm).toBeDisabled();
    fireEvent.click(confirm);
    expect(resolveReview).not.toHaveBeenCalled();
    fireEvent.click(stanceButton(third.statement!, '采纳'));
    expect(stanceButton(second.statement!, '证伪')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('将设为：2 条核实 · 1 条证伪')).toBeVisible();
    fireEvent.click(confirm);
    await waitFor(() => expect(resolveReview).toHaveBeenCalledExactlyOnceWith(review.id, {
      action: 'adjudicate', version: 1, verification_states: { 'r-1': 'verified', 'r-2': 'refuted', 'r-3': 'verified' },
      expected_target_versions: { 'r-1': 7, 'r-2': 7, 'r-3': 7 },
    }));
  });

  describe('time-succession adjudication [F4][08]', () => {
    const earlierStart = Date.UTC(2023, 10, 14, 22, 13);
    const latestStart = Date.UTC(2026, 10, 15, 1, 30, 42, 123);
    const review = makeReview({ id: 'review-1', conflict_relation_ids: ['r-2', 'r-1'], suggested_winner_id: 'r-2' });
    const acceptAndEnd = '采纳并截止';
    const confirm = '确认并截止旧关系';
    const dateLabel = '结束时间（Asia/Shanghai）';
    const stanceGroup = (relation: Relation) => screen.getByRole('radiogroup', { name: `对「${relation.statement}」的表态` });
    const endButton = (relation: Relation) => within(stanceGroup(relation)).getByRole('radio', { name: acceptAndEnd });
    const relationCard = (relation: Relation) => within(stanceGroup(relation).closest('article')!);

    function openConflict({ latest = latestStart, existingEnd = null, stale = false, readOnly = false, missing = false }: {
      latest?: number; existingEnd?: number | null; stale?: boolean; readOnly?: boolean; missing?: boolean;
    } = {}) {
      const snapshot = makeSnapshot({
        case: makeCaseInfo({ read_only: readOnly }),
        reviews: [{ ...review, stale }],
      });
      const earlier = { ...snapshot.relations[0], display_valid_at_ts: earlierStart, invalid_at_ts: existingEnd };
      const later = { ...snapshot.relations[1], display_valid_at_ts: latest, valid_at_inferred: true };
      snapshot.relations = missing ? [earlier] : [earlier, later];
      const resolveReview = vi.fn().mockResolvedValue({ version: 4, decision_id: 'd1' });
      useWorkbenchStore.setState({ snapshot, resolveReview, activeReviewId: review.id });
      render(<RightInspector />);
      return { earlier, later, snapshot, resolveReview };
    }

    it.each([
      { latest: earlierStart }, { existingEnd: latestStart },
    ])('keeps the ordinary adjudication controls for ineligible dates %j', dates => {
      const { earlier, later } = openConflict(dates);
      expect(screen.queryByRole('button', { name: '按时间接替' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: acceptAndEnd })).not.toBeInTheDocument();
      fireEvent.click(stanceButton(earlier.statement!, '采纳'));
      fireEvent.click(stanceButton(later.statement!, '采纳'));
      expect(screen.getByText('将设为：全部核实（共存）')).toBeVisible();
      expect(screen.queryByLabelText(dateLabel)).not.toBeInTheDocument();
      expect(button('确认裁决')).toBeEnabled();
    });

    it.each([{ stale: true }, { readOnly: true }, { missing: true }])(
      'shows only the disabled ordinary stances for unavailable members or actions %j', options => {
        const { earlier } = openConflict(options);
        const controls = within(stanceGroup(earlier)).getAllByRole('radio');
        expect(controls.map(control => control.textContent)).toEqual(['采纳', '证伪']);
        for (const control of controls) expect(control).toBeDisabled();
        expect(screen.queryByRole('button', { name: acceptAndEnd })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: '按时间接替' })).not.toBeInTheDocument();
      },
    );

    it('submits the exact inferred start in two clicks and clears the draft on success', async () => {
      const { earlier, later, resolveReview } = openConflict();
      const earlyGroup = stanceGroup(earlier);
      expect(screen.getAllByRole('radiogroup', { name: /^对「/ })).toEqual([earlyGroup, stanceGroup(later)]);
      expect(relationCard(later).getByText('建议保留')).toBeVisible();
      expect(within(earlyGroup).getAllByRole('radio').map(control => control.textContent))
        .toEqual(['采纳', acceptAndEnd, '证伪']);
      expect(within(stanceGroup(later)).getAllByRole('radio').map(control => control.textContent))
        .toEqual(['采纳', '证伪']);
      const footer = within(button('确认裁决').closest('.vt-review-sticky-bar')!);
      expect(footer.queryByRole('button', { name: '按时间接替' })).not.toBeInTheDocument();
      expect(screen.queryByLabelText(dateLabel)).not.toBeInTheDocument();
      fireEvent.click(endButton(earlier));
      expect(endButton(earlier)).toHaveAttribute('aria-checked', 'true');
      expect(stanceButton(earlier.statement!, '采纳')).toHaveAttribute('aria-checked', 'false');
      expect(stanceButton(later.statement!, '采纳')).toHaveAttribute('aria-checked', 'true');
      const input = relationCard(earlier).getByLabelText(dateLabel);
      expect(input).toHaveAttribute('type', 'datetime-local');
      expect(input).toHaveValue('2026-11-15T09:30');
      expect(earlyGroup.nextElementSibling).toContainElement(input);
      expect(footer.queryByLabelText(dateLabel)).not.toBeInTheDocument();
      expect(footer.queryByRole('checkbox')).not.toBeInTheDocument();
      expect(relationCard(earlier).getByText(/^≈ 默认取/)).toHaveTextContent(
        `默认取「${later.statement}」的开始时间 · 结束时间作用于整条主张`,
      );
      const consequences = within(footer.getByRole('button', { name: confirm }).closest('.vt-review-detail')!
        .querySelector('.vt-review-adjudication')!);
      expect(consequences.getByText(/^将设为：2 条均已证实（人工）/)).toHaveTextContent(
        `「${earlier.statement}」结束于 2026-11-15 09:30`,
      );
      expect(consequences.getAllByRole('listitem').map(item => item.textContent)).toEqual([
        `${earlier.statement} → 已证实（人工）`, `${later.statement} → 已证实（人工）`,
      ]);
      expect(consequences.queryByText(/仅更新该关系的结束时间/)).not.toBeInTheDocument();
      fireEvent.click(footer.getByRole('button', { name: confirm }));
      await waitFor(() => expect(resolveReview).toHaveBeenCalledExactlyOnceWith(review.id, {
        action: 'adjudicate', version: 1, verification_states: { 'r-1': 'verified', 'r-2': 'verified' },
        invalid_at_ts_by_relation: { 'r-1': latestStart }, expected_target_versions: { 'r-1': 7, 'r-2': 7 },
      }));
      await waitFor(() => expect(screen.queryByLabelText(dateLabel)).not.toBeInTheDocument());
    });

    it('clears the end draft when switching to ordinary acceptance or refutation', async () => {
      const { earlier, later, resolveReview } = openConflict();
      fireEvent.click(endButton(earlier));
      fireEvent.change(screen.getByLabelText(dateLabel), { target: { value: '2026-11-14T13:00' } });
      fireEvent.click(stanceButton(earlier.statement!, '证伪'));
      expect(stanceButton(earlier.statement!, '证伪')).toHaveAttribute('aria-checked', 'true');
      expect(stanceButton(later.statement!, '采纳')).toHaveAttribute('aria-checked', 'true');
      expect(screen.queryByLabelText(dateLabel)).not.toBeInTheDocument();
      expect(button('确认裁决')).toBeEnabled();
      fireEvent.click(endButton(earlier));
      expect(screen.getByLabelText(dateLabel)).toHaveValue('2026-11-15T09:30');
      fireEvent.click(stanceButton(earlier.statement!, '采纳'));
      expect(stanceButton(earlier.statement!, '采纳')).toHaveAttribute('aria-checked', 'true');
      expect(stanceButton(later.statement!, '采纳')).toHaveAttribute('aria-checked', 'true');
      expect(screen.queryByLabelText(dateLabel)).not.toBeInTheDocument();
      expect(screen.getByText('将设为：全部核实（共存）')).toBeVisible();
      fireEvent.click(button('确认裁决'));
      await waitFor(() => expect(resolveReview).toHaveBeenCalledExactlyOnceWith(review.id, {
        action: 'adjudicate', version: 1, verification_states: { 'r-1': 'verified', 'r-2': 'verified' },
        expected_target_versions: { 'r-1': 7, 'r-2': 7 },
      }));
    });

    it('keeps end drafts independent in a three-member conflict and submits a mixed result', async () => {
      const middle = makeRelation({ id: 'r-3', statement: '张伟离任后担任顾问', display_valid_at_ts: end });
      const conflict = { ...review, conflict_relation_ids: ['r-2', 'r-3', 'r-1'] };
      const snapshot = makeSnapshot({ reviews: [conflict] });
      snapshot.relations[1] = { ...snapshot.relations[1], display_valid_at_ts: latestStart };
      snapshot.relations.push(middle);
      const resolveReview = vi.fn().mockResolvedValue(null);
      useWorkbenchStore.setState({ snapshot, activeReviewId: conflict.id, resolveReview });
      render(<RightInspector />);
      const [first, latest] = snapshot.relations;
      fireEvent.click(endButton(middle));
      expect(stanceButton(first.statement!, '采纳')).toHaveAttribute('aria-checked', 'false');
      expect(stanceButton(first.statement!, '证伪')).toHaveAttribute('aria-checked', 'false');
      expect(button(confirm)).toBeDisabled();
      fireEvent.click(stanceButton(first.statement!, '证伪'));
      fireEvent.click(endButton(middle));
      expect(stanceButton(first.statement!, '证伪')).toHaveAttribute('aria-checked', 'true');
      fireEvent.click(endButton(first));
      expect(screen.getAllByLabelText(dateLabel)).toHaveLength(2);
      const coexist = screen.getByText(/^将设为：3 条均已证实（人工）/);
      expect(coexist).toHaveTextContent(`「${first.statement}」结束于 2026-11-15 09:30`);
      expect(coexist).toHaveTextContent(`「${middle.statement}」结束于 2026-11-15 09:30`);
      expect(coexist.textContent!.indexOf(`「${first.statement}」`))
        .toBeLessThan(coexist.textContent!.indexOf(`「${middle.statement}」`));
      fireEvent.change(relationCard(middle).getByLabelText(dateLabel), { target: { value: '2026-11-14T13:00' } });
      fireEvent.click(stanceButton(latest.statement!, '证伪'));
      expect(screen.getAllByLabelText(dateLabel)).toHaveLength(2);
      fireEvent.click(stanceButton(first.statement!, '采纳'));
      expect(relationCard(first).queryByLabelText(dateLabel)).not.toBeInTheDocument();
      expect(relationCard(middle).getByLabelText(dateLabel)).toHaveValue('2026-11-14T13:00');
      expect(screen.getByText(/^将设为：2 条核实 · 1 条证伪/)).toHaveTextContent(
        `「${middle.statement}」结束于 2026-11-14 13:00`,
      );
      fireEvent.click(button(confirm));
      await waitFor(() => expect(resolveReview).toHaveBeenCalledExactlyOnceWith(conflict.id, {
        action: 'adjudicate', version: 1, verification_states: { 'r-1': 'verified', 'r-2': 'refuted', 'r-3': 'verified' },
        invalid_at_ts_by_relation: { 'r-3': Date.UTC(2026, 10, 14, 5) },
        expected_target_versions: { 'r-1': 7, 'r-2': 7, 'r-3': 7 },
      }));
    });

    it('sorts negative and zero starts, keeps ties stable, and places missing members last [F4]', () => {
      const conflict = { ...review, conflict_relation_ids: ['missing', 'r-2', 'r-1', 'r-3'] };
      const snapshot = makeSnapshot({ reviews: [conflict] });
      const [first, second] = snapshot.relations.map(relation => ({ ...relation, display_valid_at_ts: 0 }));
      const earliest = makeRelation({ id: 'r-3', statement: '更早的主张', display_valid_at_ts: -1 });
      snapshot.relations = [first, second, earliest];
      const resolveReview = vi.fn();
      useWorkbenchStore.setState({ snapshot, activeReviewId: conflict.id, resolveReview });
      render(<RightInspector />);

      const lastCard = stanceGroup(first).closest('article')!;
      expect(Array.from(lastCard.parentElement!.children)).toEqual([
        stanceGroup(earliest).closest('article'), stanceGroup(second).closest('article'), lastCard,
        screen.getByText('关系已不可用'),
      ]);
      expect(stanceButton(earliest.statement!, '采纳')).toBeDisabled();
      const approve = button('确认裁决');
      expect(approve).toBeDisabled();
      fireEvent.click(approve);
      expect(resolveReview).not.toHaveBeenCalled();
    });

    it('blocks invalid ends and submits an edited end in the case timezone despite warnings', async () => {
      const existingEnd = Date.UTC(2026, 10, 18, 4);
      const { earlier, later, resolveReview } = openConflict({ existingEnd });
      fireEvent.click(endButton(earlier));
      const card = relationCard(earlier);
      const input = card.getByLabelText(dateLabel);
      fireEvent.change(input, { target: { value: '' } });
      expect(card.getByRole('alert')).toHaveTextContent('请填写有效的结束时间');
      expect(button(confirm)).toBeDisabled();
      fireEvent.change(input, { target: { value: formatCaseLocalDateTimeInput(earlierStart, 'Asia/Shanghai') } });
      expect(card.getByRole('alert')).toHaveTextContent(/^结束时间须晚于该关系的开始时间/);
      expect(button(confirm)).toBeDisabled();
      expect(resolveReview).not.toHaveBeenCalled();
      fireEvent.change(input, { target: { value: '2026-11-16T14:25' } });
      expect(card.getByRole('status')).toHaveTextContent(`结束时间晚于「${later.statement}」的开始时间，两者仍会重叠`);
      expect(card.getByRole('status')).toHaveTextContent('该关系已有结束时间 2026-11-18 12:00，将改为 2026-11-16 14:25');
      expect(button(confirm)).toBeEnabled();
      fireEvent.click(button(confirm));
      await waitFor(() => expect(resolveReview).toHaveBeenCalledExactlyOnceWith(review.id, {
        action: 'adjudicate', version: 1, verification_states: { 'r-1': 'verified', 'r-2': 'verified' },
        invalid_at_ts_by_relation: { 'r-1': Date.UTC(2026, 10, 16, 6, 25) },
        expected_target_versions: { 'r-1': 7, 'r-2': 7 },
      }));
    });

    it('clears edited ends when reconfirming participant drift and navigating to a different review', () => {
      const { snapshot, earlier, later } = openConflict();
      fireEvent.click(endButton(earlier));
      fireEvent.change(screen.getByLabelText(dateLabel), { target: { value: '2026-11-14T13:00' } });
      act(() => setSnapshot({ ...snapshot, version: 4, relations: [
        earlier, { ...later, version: 8, display_valid_at_ts: latestStart + 60_000 },
      ], reviews: [review, makeReview({ id: 'another-conflict' })] }));
      expect(button(confirm)).toBeDisabled();
      fireEvent.click(button('确认最新复核版本'));
      expect(screen.queryByLabelText(dateLabel)).not.toBeInTheDocument();
      expect(button('确认裁决')).toBeEnabled();
      fireEvent.click(endButton(earlier));
      expect(screen.getByLabelText(dateLabel)).toHaveValue('2026-11-15T09:31');
      expect(button(confirm)).toBeEnabled();
      fireEvent.change(screen.getByLabelText(dateLabel), { target: { value: '2026-11-14T15:00' } });
      act(() => useWorkbenchStore.getState().selectReview('another-conflict'));
      expect(screen.queryByLabelText(dateLabel)).not.toBeInTheDocument();
      fireEvent.click(endButton(earlier));
      expect(screen.getByLabelText(dateLabel)).toHaveValue('2026-11-15T09:31');
    });

    it('labels succession and plain adjudication in review history and recent case activity', () => {
      const resolved = { ...review, status: 'resolved' } as const;
      useWorkbenchStore.setState({
        snapshot: makeSnapshot({ reviews: [resolved] }),
        decisions: [makeDecision(), makeDecision({
          id: 'succession-decision', after: { relations: { 'r-1': { invalid_at_ts: latestStart } } },
        })],
      });
      render(<RightInspector />);
      const recent = within(screen.getByRole('region', { name: '近期操作' }));
      expect(recent.getByText('按时间接替裁决')).toBeVisible();
      expect(recent.getByText('处理主张冲突')).toBeVisible();
      act(() => useWorkbenchStore.getState().selectReview(review.id));
      expect(screen.getByText(/^按时间接替裁决 · /)).toBeVisible();
      expect(screen.getByText(/^处理主张冲突 · /)).toBeVisible();
    });
  });

  it.each([
    ['', {}],
    ['   ', {}],
    ['口径相容', { note: '口径相容' }],
  ] as const)('dismisses a conflict with explanation %j and no member stances [F4]', async (draft, noteFields) => {
    const review = makeReview({ id: 'review-1' });
    const resolveReview = vi.fn().mockResolvedValue(null);
    useWorkbenchStore.setState({ snapshot: makeSnapshot({ reviews: [review] }), resolveReview, activeReviewId: review.id });
    render(<RightInspector />);
    const note = screen.getByRole('textbox', { name: '处理说明（选填）' });
    expect(note).not.toBeRequired();
    fireEvent.change(note, { target: { value: draft } });
    const dismiss = button('仅关闭，不裁决');
    expect(dismiss).toBeEnabled();
    fireEvent.click(dismiss);
    await waitFor(() => expect(resolveReview).toHaveBeenCalledExactlyOnceWith(review.id, {
      version: 1, ...noteFields, action: 'dismiss', expected_target_versions: { 'r-1': 7, 'r-2': 7 },
    }));
    if (!('note' in noteFields)) expect(resolveReview.mock.lastCall?.[1]).not.toHaveProperty('note');
    await waitFor(() => expect(dismiss).toBeEnabled());
    expect(note).toHaveValue(draft);
  });

  it('uses a concrete correction for a stale proposal and compares the exact triggering evidence', async () => {
    const review = proposal({ stale: true, stale_reason: '目标起点已变化', trigger_relation_id: null, trigger_evidence_id: evidence.id });
    const resolveReview = vi.fn().mockResolvedValue({ version: 4, decision_id: 'd1' });
    const unrelated = { ...evidence, id: 'other', excerpt: '同一关系的另一段摘录' };
    const snapshot = makeSnapshot({ reviews: [review] });
    snapshot.relations[0] = { ...snapshot.relations[0], evidence_count: 2, evidences: [unrelated, evidence] };
    useWorkbenchStore.setState({ snapshot, activeReviewId: review.id, resolveReview });
    render(<RightInspector />);
    const trigger = screen.getByRole('heading', { name: '触发证据' }).closest('article')!;
    expect(within(trigger).getByText(evidence.excerpt)).toBeVisible();
    expect(within(trigger).queryByText(unrelated.excerpt)).not.toBeInTheDocument();
    expect(screen.getByText(/目标起点已变化/)).toBeVisible();
    expect(button('批准结束')).toBeDisabled();
    const input = screen.getByLabelText('指定结束时间（Asia/Shanghai）');
    fireEvent.change(input, { target: { value: '2023-01-01T09:00' } });
    expect(button('批准结束')).toBeDisabled();
    fireEvent.change(input, { target: { value: '2024-01-01T09:00' } });
    expect(button('批准结束')).toBeEnabled();
    fireEvent.change(screen.getByRole('textbox', { name: '处理说明（选填）' }), { target: { value: '核实结束' } });
    fireEvent.click(button('批准结束'));
    await waitFor(() => expect(resolveReview).toHaveBeenCalledExactlyOnceWith(review.id, {
      version: 8, note: '核实结束', action: 'approve', approved_invalid_at_ts: Date.UTC(2024, 0, 1, 1),
      expected_target_versions: { 'r-1': 7 },
    }));
  });

  it.each(['accept', 'edit'] as const)('can %s a fresh proposal that replaces the existing end [F4]', async choice => {
    const proposedEnd = Date.UTC(2024, 0, 2, 1, 0, 30, 123);
    const currentEnd = Date.UTC(2024, 0, 3, 1);
    const review = proposal({ proposed_invalid_at_ts: proposedEnd, stale: false });
    const snapshot = makeSnapshot({ reviews: [review] });
    snapshot.relations[0] = makeRelation({ display_valid_at_ts: proposedEnd - 10_000, invalid_at_ts: currentEnd });
    const resolveReview = vi.fn().mockResolvedValue(null);
    useWorkbenchStore.setState({ snapshot, activeReviewId: review.id, resolveReview });
    render(<RightInspector />);

    expect(screen.getByText('提议结束时间 · 2024-01-02 09:00')).toBeVisible();
    expect(screen.getByText('当前结束').nextElementSibling).toHaveTextContent('2024-01-03 09:00');
    const input = screen.getByLabelText('指定结束时间（Asia/Shanghai）');
    const approve = button('批准结束');
    expect(screen.getByText(
      '仅更新该关系的结束时间，保留核实状态和核实来源。可单步撤销。',
    )).toBeVisible();
    expect(input).toHaveValue('2024-01-02T09:00');
    expect(approve).toBeEnabled();
    expect(resolveReview).not.toHaveBeenCalled();
    if (choice === 'edit') {
      fireEvent.change(input, { target: { value: '2024-01-02T08:59' } });
      expect(approve).toBeDisabled();
      fireEvent.change(input, { target: { value: '2024-01-02T09:30' } });
      expect(approve).toBeEnabled();
    }
    fireEvent.click(approve);
    await waitFor(() => expect(resolveReview).toHaveBeenCalledExactlyOnceWith(review.id, {
      action: 'approve', version: 8, expected_target_versions: { 'r-1': 7, 'r-2': 7 },
      approved_invalid_at_ts: choice === 'edit' ? Date.UTC(2024, 0, 2, 1, 30) : proposedEnd,
    }));
  });

  it.each([null, start])('requires a concrete correction for unusable proposed end %s [F4]', proposedEnd => {
    const review = proposal({ proposed_invalid_at_ts: proposedEnd });
    const snapshot = makeSnapshot({ reviews: [review] });
    snapshot.relations[0] = makeRelation({ invalid_at_ts: end });
    const resolveReview = vi.fn();
    useWorkbenchStore.setState({ snapshot, activeReviewId: review.id, resolveReview });
    render(<RightInspector />);
    const input = screen.getByLabelText('指定结束时间（Asia/Shanghai）');
    const approve = button('批准结束');
    expect(input).toHaveValue('');
    expect(approve).toBeDisabled();
    fireEvent.click(approve);
    expect(resolveReview).not.toHaveBeenCalled();
  });

  it('maps proposal convert, reject and defer to the owning review with the required roles', async () => {
    const review = proposal({ trigger_relation_id: null, trigger_evidence_id: evidence.id });
    const resolveReview = vi.fn().mockResolvedValue(null);
    const snapshot = makeSnapshot({ reviews: [review] });
    snapshot.relations.unshift(makeRelation({ id: 'unrelated', from_entity: 'ent-c', to_entity: 'ent-c', statement: '无共同端点' }));
    useWorkbenchStore.setState({ snapshot, activeReviewId: review.id, resolveReview });
    render(<RightInspector />);
    expect(screen.queryByRole('button', { name: '转为冲突' })).not.toBeInTheDocument();
    fireEvent.click(button('更多'));
    expect(button('转为冲突')).toBeDisabled();
    const counterpart = screen.getByRole('combobox', { name: '选择冲突关系' });
    fireEvent.focus(counterpart);
    const options = within(screen.getByRole('listbox', { name: '选择冲突关系' }));
    expect(options.queryByRole('option', { name: /张伟担任星辰科技首席架构师/ })).not.toBeInTheDocument();
    expect(options.getAllByRole('option')[0]).toHaveTextContent('星辰科技与林芳曾有合作');
    fireEvent.click(options.getByRole('option', { name: /星辰科技与林芳曾有合作/ }));
    expect(button('转为冲突')).toBeEnabled();
    fireEvent.change(screen.getByRole('textbox', { name: '处理说明（选填）' }), { target: { value: '待核对' } });
    fireEvent.click(button('转为冲突'));
    await waitFor(() => expect(button('暂缓')).toBeEnabled());
    expect(resolveReview).toHaveBeenLastCalledWith(review.id, { version: 8, note: '待核对', action: 'convert_to_conflict',
      counterpart_relation_id: 'r-2', expected_target_versions: { 'r-1': 7, 'r-2': 7 } });
    fireEvent.click(button('驳回提议'));
    await waitFor(() => expect(button('暂缓')).toBeEnabled());
    expect(resolveReview).toHaveBeenLastCalledWith(review.id, { version: 8, note: '待核对', action: 'dismiss',
      expected_target_versions: { 'r-1': 7 } });
    fireEvent.click(button('暂缓'));
    await waitFor(() => expect(resolveReview).toHaveBeenLastCalledWith(review.id, { version: 8, note: '待核对', action: 'hold',
      expected_target_versions: { 'r-1': 7 } }));
  });

  it.each([
    ['adjudicate', '确认裁决', makeReview({ id: 'review-1', version: 9 }), { statement: '更新后的参与关系' }],
    ['approve', '批准结束', proposal(), { statement: '更新后的参与关系' }],
    ['adjudicate', '确认裁决', makeReview({ id: 'review-1', version: 9 }), { asserted_by: '另一位陈述人' }],
  ] as const)('blocks %s on participant drift and sends reconfirmed participant revisions [F4]', async (action, label, review, change) => {
    const snapshot = makeSnapshot({ reviews: [review] });
    const resolveReview = vi.fn().mockResolvedValue(null);
    useWorkbenchStore.setState({ snapshot, activeReviewId: review.id, resolveReview });
    render(<RightInspector />);
    const statement = snapshot.relations[0].statement!;
    if (action === 'adjudicate') fireEvent.click(stanceButton(statement, '采纳'));
    fireEvent.click(button('更多'));
    const note = screen.getByRole('textbox', { name: '处理说明（选填）' });
    fireEvent.change(note, { target: { value: '保留复核草稿' } });
    expect(button(label)).toBeEnabled();
    const changed = { ...snapshot.relations[1], version: 8, ...change };
    act(() => setSnapshot({ ...snapshot, version: 4, relations: [snapshot.relations[0], changed] }));
    expect(screen.getByText(/复核项或参与关系已更新/)).toBeVisible();
    expect(button(label)).toBeDisabled();
    expect(button('暂缓')).toBeDisabled();
    if (action === 'adjudicate') expect(stanceButton(statement, '证伪')).toBeDisabled();
    fireEvent.click(button(label));
    expect(resolveReview).not.toHaveBeenCalled();
    fireEvent.click(button('确认最新复核版本'));
    expect(note).toHaveValue('保留复核草稿');
    if (action === 'adjudicate') {
      expect(stanceButton(statement, '采纳')).toHaveAttribute('aria-checked', 'true');
      expect(stanceButton(changed.statement!, '证伪')).toHaveAttribute('aria-checked', 'true');
    }
    fireEvent.click(button(label));
    await waitFor(() => expect(resolveReview).toHaveBeenCalledExactlyOnceWith(review.id, expect.objectContaining({
      action, version: review.version, note: '保留复核草稿', expected_target_versions: { 'r-1': 7, 'r-2': 8 },
      ...(action === 'adjudicate' ? { verification_states: { 'r-1': 'verified', 'r-2': 'refuted' } } : {}),
    })));
  });

  it('preserves a sub-minute timeline proposal when the override is toggled without a date edit [F4]', async () => {
    const proposedEnd = Date.UTC(2024, 0, 1, 1, 0, 30, 123);
    const review = proposal({ proposed_invalid_at_ts: proposedEnd });
    const snapshot = makeSnapshot({ reviews: [review] });
    snapshot.relations[0] = makeRelation({ display_valid_at_ts: proposedEnd - 10_000 });
    const resolveReview = vi.fn().mockResolvedValue(null);
    useWorkbenchStore.setState({ snapshot, activeReviewId: review.id, resolveReview });
    render(<RightInspector />);
    fireEvent.change(screen.getByRole('textbox', { name: '处理说明（选填）' }), { target: { value: '同意原提议' } });
    fireEvent.click(screen.getByRole('checkbox', { name: '指定结束时间' }));
    expect(screen.getByLabelText('指定结束时间（Asia/Shanghai）')).toHaveValue('2024-01-01T09:00');
    expect(button('批准结束')).toBeEnabled();
    fireEvent.click(button('批准结束'));
    await waitFor(() => expect(resolveReview).toHaveBeenCalledExactlyOnceWith(review.id, {
      action: 'approve', version: 8, note: '同意原提议', expected_target_versions: { 'r-1': 7, 'r-2': 7 },
    }));
  });

  it('creates a manual conflict from the relation comparison only with a cause', async () => {
    const createManualConflict = vi.fn().mockResolvedValue({ id: 'manual-1', version: 4 });
    useWorkbenchStore.setState({ selectedRelationIds: ['r-1', 'r-2'], createManualConflict });
    render(<RightInspector />);
    expect(button('标记冲突')).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox', { name: '复核原因' }), { target: { value: '来源互相矛盾' } });
    fireEvent.click(button('标记冲突'));
    await waitFor(() => expect(createManualConflict).toHaveBeenCalledExactlyOnceWith({
      version: 3, conflict_relation_ids: ['r-1', 'r-2'], reason: '来源互相矛盾',
    }));
  });

  it('uses the latest eligible decision and skips undo events themselves', () => {
    const older = makeDecision({ id: 'older', created_at_ts: start });
    const newest = makeDecision({ id: 'newest' });
    expect(latestUndoableDecision([older, newest], 'review', 'review-1')).toBe(newest);
    expect(latestUndoableDecision([makeDecision({ action: 'undo' }), newest], 'review', 'review-1')).toBe(newest);
    expect(latestUndoableDecision([{ ...newest, undone: true, undo: { eligible: false, reason: 'already_undone' } }], 'review', 'review-1')).toBeUndefined();
  });

  it('uses server eligibility regardless of the display snapshot revision', () => {
    const current = makeDecision({
      inputs: { target_revisions: [
        { label: 'VT_ReviewItem', id: 'review-1', version: 3 },
        { label: 'VT_Relation', id: 'r-1', version: 7 },
      ] },
    });
    expect(latestUndoableDecision([current], 'review', 'review-1')).toBe(current);
    for (const reason of ['target_changed', 'target_missing', 'legacy_incompatible', 'irreversible'] as const) {
      const ineligible = { ...current, undo: { eligible: false, reason } };
      expect(latestUndoableDecision([ineligible], 'review', 'review-1')).toBeUndefined();
    }
  });

  it('lists resolved and dismissed reviews in history while counting only open and marking hidden targets', () => {
    const conflict = makeReview({ id: 'open' });
    const snap = makeSnapshot({
      reviews: [conflict, proposal({ id: 'closed', status: 'resolved' }), proposal({ id: 'dismissed', status: 'dismissed' })],
    });
    const [preview, counterpart] = snap.relations;
    snap.relations[1] = { ...counterpart, hidden: true };
    const pendingName = `${preview.statement} 已隐藏`;
    const resolvedName = `${preview.statement} 结束时间提议 · 已处理 · 已隐藏`;
    const dismissedName = `${preview.statement} 结束时间提议 · 已驳回 · 已隐藏`;
    setSnapshot(snap);
    render(<>
      <TopBar navigate={vi.fn()} onOpenSettings={vi.fn()} onTogglePreview={vi.fn()} />
      <RightInspector />
    </>);
    const overview = within(screen.getByRole('region', { name: '复核' }));
    expect(overview.getByText('待复核 1 条')).toBeVisible();
    const expand = overview.getByRole('button', { name: '展开队列' });
    expect(expand).toHaveAttribute('aria-expanded', 'false');
    expect(overview.queryByRole('button', { name: pendingName })).not.toBeInTheDocument();
    fireEvent.click(overview.getByText('复核历史'));
    expect(overview.getByRole('button', { name: resolvedName })).toBeVisible();
    expect(overview.getByRole('button', { name: dismissedName })).toBeVisible();
    expect(expand).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(expand);
    expect(overview.getByRole('button', { name: pendingName, pressed: false })).toBeVisible();

    fireEvent.click(button('待复核 1'));
    const queue = within(screen.getByRole('region', { name: '待复核队列' }));
    expect(queue.getByText('第 1 / 1 条')).toBeVisible();
    const trigger = queue.getByRole('button', { name: '队列' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(queue.queryByRole('group', { name: '队列' })).not.toBeInTheDocument();
    fireEvent.click(trigger);
    const popup = queue.getByRole('group', { name: '队列' });
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(trigger).toHaveAttribute('aria-controls', popup.id);
    expect(trigger).toHaveFocus();
    fireEvent.keyDown(trigger, { key: 'Escape', isComposing: true });
    expect(popup).toBeVisible();
    expect(within(popup).getByRole('heading', { name: '冲突 1' })).toBeVisible();
    const pendingRow = within(popup).getByRole('button', { name: pendingName, pressed: true });
    expect(within(pendingRow).getByText(preview.statement!)).toBeVisible();
    expect(within(pendingRow).getByText('已隐藏')).toBeVisible();
    expect(pendingRow).not.toHaveTextContent(counterpart.statement!);
    expect(pendingRow).not.toHaveTextContent(/主张冲突|待复核/);
    const detail = within(screen.getByRole('region', { name: '主张冲突' }));
    expect(detail.getByText(conflict.reason)).toBeVisible();
    expect(detail.getByRole('button', { name: preview.statement! })).toBeVisible();
    expect(detail.getByRole('button', { name: `${counterpart.statement} · 已隐藏` })).toBeVisible();
    fireEvent.pointerDown(detail.getByText(conflict.reason));
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
    fireEvent.click(trigger);
    fireEvent.click(within(popup).getByText('复核历史'));
    const resolved = within(popup).getByRole('button', { name: resolvedName });
    expect(resolved).toBeVisible();
    expect(within(popup).getByRole('button', { name: dismissedName })).toBeVisible();
    fireEvent.click(resolved);
    expect(screen.getByRole('heading', { name: '结束时间提议' })).toBeVisible();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
    fireEvent.click(trigger);
    fireEvent.click(within(popup).getByRole('button', { name: pendingName, pressed: false }));
    expect(screen.getByRole('region', { name: '主张冲突' })).toBeVisible();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
    fireEvent.click(trigger);
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('labels queue rows from the trimmed reason or kind when members are missing [F4][09]', () => {
    setSnapshot(makeSnapshot({
      relations: [],
      reviews: [makeReview({ id: 'missing-conflict', reason: '  原关系已删除  ' }), proposal({ reason: '   ' })],
    }));
    render(<RightInspector />);

    const queue = within(screen.getByRole('region', { name: '复核' }));
    fireEvent.click(queue.getByRole('button', { name: '展开队列' }));
    expect(queue.getByRole('button', { name: '原关系已删除' }).textContent).toBe('原关系已删除');
    expect(queue.getByRole('button', { name: '结束时间提议' })).toBeVisible();
  });

  it('summarizes differences and filters open reviews without changing the total [F4]', () => {
    setSnapshot(makeSnapshot({
      relations: [makeRelation({ modality: 'planned', best_source_tier: 3 }),
        makeRelation({ id: 'r-2', modality: 'denied', best_source_tier: 2 })],
      reviews: [makeReview({ id: 'review-1' }), proposal({ stale: true, stale_reason: 'relation_time_changed' })],
    }));
    render(<RightInspector />);
    const queue = within(screen.getByRole('region', { name: '复核' }));
    fireEvent.click(queue.getByRole('button', { name: '展开队列' }));
    expect(queue.getByText('计划 vs 否认 · T3 vs T2')).toBeVisible();
    const filter = queue.getByRole('combobox', { name: '筛选待复核' });
    fireEvent.change(filter, { target: { value: 'stale' } });
    expect(queue.queryByText('计划 vs 否认 · T3 vs T2')).not.toBeInTheDocument();
    expect(queue.getByRole('button', { description: /过期$/ })).toBeVisible();
    expect(queue.getByText('待复核 2 条')).toBeVisible();
  });

  it('keeps closed reviews accessible after the final pending item and shows recent case activity directly', () => {
    const review = makeReview({ id: 'review-1', status: 'resolved' });
    const snapshot = makeSnapshot({ reviews: [review] });
    useWorkbenchStore.setState({ snapshot, decisions: [makeDecision()] });
    render(<RightInspector />);

    expect(screen.queryByRole('button', { name: /待复核$/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '待复核队列' })).not.toBeInTheDocument();
    const sections = screen.getAllByRole('region', { name: '复核' });
    expect(sections).toHaveLength(1);
    const [section] = sections;
    const caseHeader = screen.getByRole('heading', { name: snapshot.case.name }).closest('header')!;
    expect(within(caseHeader.parentElement!).getByText('模板', { selector: 'dl > dt' })).toBeVisible();
    expect(caseHeader.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByText('无待复核', { exact: true })).toHaveLength(1);
    expect(within(section).getByText('无待复核', { exact: true })).toBeVisible();
    const recent = screen.getByRole('region', { name: '近期操作' });
    expect(recent.closest('details')).toBeNull();
    expect(within(recent).getByText('处理主张冲突')).toBeVisible();
    expect(within(recent).queryByRole('button', { name: /撤销/ })).not.toBeInTheDocument();
    const history = within(section).getByText('复核历史');
    expect(history.closest('details')).not.toHaveAttribute('open');
    fireEvent.click(history);
    expect(history.closest('details')).toHaveAttribute('open');
    fireEvent.click(within(section).getByRole('button', { name: /主张冲突 · 已处理/ }));
    expect(screen.queryByRole('heading', { name: snapshot.case.name })).not.toBeInTheDocument();
    const queue = within(screen.getByRole('region', { name: '待复核队列' }));
    expect(queue.getByText('无待复核')).toBeVisible();
    const trigger = queue.getByRole('button', { name: '队列', expanded: false });
    fireEvent.click(trigger);
    const popup = within(queue.getByRole('group', { name: '队列' }));
    fireEvent.click(popup.getByText('复核历史'));
    fireEvent.click(popup.getByRole('button', { name: /主张冲突 · 已处理/, pressed: true }));
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
    expect(button('撤销本次裁决')).toBeVisible();
    fireEvent.click(within(screen.getByRole('group', { name: '检查器导航' })).getByRole('button', { name: '后退' }));
    const overview = within(screen.getByRole('region', { name: '复核' }));
    expect(overview.getByText('复核历史')).toBeVisible();
    expect(screen.getAllByText('无待复核', { exact: true })).toHaveLength(1);
  });
});

import { start, source, evidence, makeCaseInfo, makeRelation, makeSnapshot, proposal, setSnapshot, button, historyButton } from './harness';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { makeReview } from '../../api/__tests__/fixtures';
import { useWorkbenchStore, type InspectorNavEntry } from '../../store/workbenchStore';
import { RightInspector } from '../RightInspector';
import { RightToolDock } from '../RightToolDock';
import { encodeFrames, golden, recordedAnswer } from '../../analysis/__tests__/golden';

describe('RightInspector v2 [F2][F4][F5][F6]', () => {
  it.each([
    { entry: { kind: 'case' }, sections: ['复核', '已隐藏对象', '已合并实体', '近期操作'] },
    { entry: { kind: 'entity', id: 'ent-a' }, sections: ['关联关系'] },
    { entry: { kind: 'relation', id: 'r-1' }, sections: ['关联复核', '来源记录', '衍生依据'] },
    { entry: { kind: 'source', id: source.id }, sections: ['信源图片', '关联关系', '涉及实体'] },
    { entry: { kind: 'multi_entity', ids: ['ent-a', 'ent-b'] }, sections: ['直接关系', '共同关联实体', '共同信源'] },
  ] satisfies { entry: InspectorNavEntry; sections: string[] }[])(
    'toggles secondary sections for $entry.kind [F2][F4][F5][09]', ({ entry, sections }) => {
      const review = makeReview({ id: 'review-1' });
      setSnapshot(makeSnapshot({
        sources: [{ ...source, image_ids: ['img-1'] }], reviews: [review],
        relations: [makeRelation({ open_review_ids: [review.id], derived_from: [{ kind: 'source', id: source.id }] })],
      }));
      useWorkbenchStore.getState().navigateInspector(entry);
      render(<RightInspector />);

      for (const name of sections) {
        const region = within(screen.getByRole('region', { name }));
        const summary = region.getByRole('heading', { name, level: 3 }).closest('summary')!;
        const disclosure = summary.closest('details')!;
        const body = disclosure.querySelector('.vt-insp-card-body');
        if (name === '衍生依据') {
          expect(disclosure).not.toHaveAttribute('open');
          expect(body).not.toBeVisible();
          fireEvent.click(summary);
        }
        expect(disclosure).toHaveAttribute('open');
        expect(body).toBeVisible();
        fireEvent.click(summary);
        expect(disclosure).not.toHaveAttribute('open');
        expect(body).toBeInTheDocument();
        expect(body).not.toBeVisible();
        fireEvent.click(summary);
        expect(disclosure).toHaveAttribute('open');
        expect(body).toBeVisible();
      }
    },
  );

  it('mounts entity evidence only while its section is open [F2][09]', async () => {
    setSnapshot(makeSnapshot({ relations: [makeRelation()] }));
    useWorkbenchStore.getState().navigateInspector({ kind: 'entity', id: 'ent-a' });
    render(<RightInspector />);

    const region = within(screen.getByRole('region', { name: '支撑证据摘录' }));
    const summary = region.getByRole('heading', { name: '支撑证据摘录' }).closest('summary')!;
    const disclosure = summary.closest('details');
    expect(disclosure).not.toHaveAttribute('open');
    expect(region.queryByText(evidence.excerpt)).not.toBeInTheDocument();
    fireEvent.click(summary);
    expect(await region.findByText(evidence.excerpt)).toBeVisible();
    fireEvent.click(summary);
    await waitFor(() => expect(region.queryByText(evidence.excerpt)).not.toBeInTheDocument());
    fireEvent.click(summary);
    expect(await region.findByText(evidence.excerpt)).toBeVisible();
  });

  it('switches to exact citation evidence while the analysis turn finishes in the background [F6][09]', async () => {
    const question = '这条关系的证据是什么？';
    const answer = '已找到原始证据 [R1]（置信度：中）';
    const recording = recordedAnswer('- ' + answer, {
      items: [{ tag: 'R1', relation_id: 'r-1', flags: [] }],
      judgments: [],
    }, question);
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
        stream.enqueue(encoder.encode(encodeFrames(recording.frames.slice(0, 3))));
      },
    });
    sessionStorage.clear();
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/turns')) return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
      if (url.endsWith('/sessions')) return Response.json(init?.method === 'POST' ? golden.session : []);
      if (init?.method === 'PATCH') return new Response(null, { status: 204 });
      return Response.json(recording.reopened);
    });
    vi.stubGlobal('fetch', fetchMock);
    useWorkbenchStore.setState({ selectedEntityIds: ['ent-a', 'ent-b'] });
    render(<RightToolDock caseId="case-1" />);
    fireEvent.click(screen.getByTestId('rail-analysis-toggle'));
    expect(screen.queryByRole('region', { name: '详情' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: '提问' }), { target: { value: question } });
    await waitFor(() => expect(button('发送问题')).toBeEnabled());
    fireEvent.click(button('发送问题'));
    const cite = await screen.findByRole('button', { name: '[R1]' });
    expect(cite).toBeEnabled();
    fireEvent.click(cite, { detail: 1 });
    const details = screen.getByRole('region', { name: '详情' });
    expect(within(details).getByText(evidence.excerpt)).toBeVisible();
    expect(details).toHaveFocus();
    expect(useWorkbenchStore.getState().analysisHighlightedRelationIds).toEqual([]);
    expect(useWorkbenchStore.getState().asOfTs).toBe(start);
    expect(screen.getByTestId('analysis-panel')).not.toBeVisible();
    expect(cite).toBeInTheDocument();
    expect(useWorkbenchStore.getState()).toMatchObject({
      analysisPanelOpen: false, rightPanelOpen: true, analysisHintIds: ['ent-a', 'ent-b'],
    });
    expect(screen.queryByRole('tab', { name: /详情|分析/ })).not.toBeInTheDocument();
    await act(async () => {
      stream.enqueue(encoder.encode(encodeFrames(recording.frames.slice(3))));
      stream.close();
    });
    fireEvent.click(button('← 返回 AI 分析'));
    expect(screen.queryByRole('region', { name: '详情' })).not.toBeInTheDocument();
    expect(button('[R1]')).toBe(cite);
    expect(screen.getByRole('group', { name: '视图提示' })).toHaveTextContent(/张伟.*星辰科技/);
    fireEvent.click(button('高亮此回合的引用'));
    expect(useWorkbenchStore.getState().analysisHighlightedRelationIds).toEqual(['r-1']);
    fireEvent.click(button('关闭 AI 分析'));
    expect(screen.getByTestId('rail-analysis-toggle')).toHaveFocus();
    expect(screen.queryByRole('region', { name: 'AI 分析' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('rail-analysis-toggle'));
    expect(screen.getByRole('button', { name: '[R1]' })).toBe(cite);
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/turns'))).toHaveLength(1);
  });

  it('opens analysis with the selected pair or all nodes of an inspected path [F5][F6][B10]', () => {
    render(<RightInspector />);
    const state = useWorkbenchStore.getState();
    act(() => state.navigateInspector({ kind: 'multi_entity', ids: ['ent-a', 'ent-b'] }));
    fireEvent.click(button('问 AI'));
    expect(useWorkbenchStore.getState().analysisHintIds).toEqual(['ent-a', 'ent-b']);
    act(() => state.startPath('ent-a', 'ent-c'));
    fireEvent.click(button('问 AI'));
    expect(useWorkbenchStore.getState().analysisHintIds).toEqual(['ent-a', 'ent-b', 'ent-c']);
  });

  it('offers analysis on official samples and limits the rail in fixture and preview [F6][09]', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json([]));
    useWorkbenchStore.setState({ selectedEntityIds: ['ent-a'] });
    render(<RightToolDock caseId="case-1" />);
    const entry = screen.getByTestId('rail-analysis-toggle');
    expect(entry).toHaveAttribute('aria-pressed', 'false');
    act(() => setSnapshot(makeSnapshot({ case: makeCaseInfo({ read_only: true, is_sample: true }) })));
    fireEvent.click(entry);
    expect(entry).toHaveAttribute('aria-pressed', 'true');
    fireEvent.change(screen.getByRole('textbox', { name: '提问' }), { target: { value: '请核对证据' } });
    await waitFor(() => expect(button('发送问题')).toBeEnabled());
    act(() => useWorkbenchStore.getState().setPreview(true));
    expect(screen.queryByTestId('right-tool-rail')).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'AI 分析' })).not.toBeInTheDocument();
    act(() => useWorkbenchStore.getState().setPreview(false));
    expect(screen.getByRole('region', { name: 'AI 分析' })).toBeVisible();
    expect(screen.queryByRole('region', { name: '详情' })).not.toBeInTheDocument();
    act(() => useWorkbenchStore.setState({ appMode: 'fixture' }));
    expect(within(screen.getByTestId('right-tool-rail')).getAllByRole('button')).toEqual([screen.getByTestId('rail-detail-toggle')]);
    expect(screen.queryByRole('region', { name: 'AI 分析' })).not.toBeInTheDocument();
  });

  it('switches between the two rail tools and collapses the dock [09]', () => {
    setSnapshot(makeSnapshot({ reviews: [proposal()] }));
    render(<RightToolDock caseId="case-1" />);
    const rail = screen.getByRole('toolbar', { name: '右侧工具栏' });
    const detail = within(rail).getByRole('button', { name: '详情', pressed: true });
    const analysis = within(rail).getByRole('button', { name: 'AI 分析', pressed: false });
    expect(within(rail).getAllByRole('button')).toEqual([detail, analysis]);
    expect(detail.querySelector('svg.lucide-file-text')).toBeInTheDocument();
    expect(detail.querySelector('.vt-insp-amber-dot')).toBeVisible();
    expect(analysis.querySelector('svg.lucide-sparkles')).toBeInTheDocument();

    fireEvent.click(analysis);
    expect(detail).toHaveAttribute('aria-pressed', 'false');
    expect(analysis).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(detail);
    expect(detail).toHaveAttribute('aria-pressed', 'true');
    expect(analysis).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(detail);
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    expect(rail).toBeVisible();
  });
});

describe('inspector navigation [R7][F2]', () => {
  it('restores scroll on back and resets on forward or new navigation', () => {
    render(<RightInspector />);
    const state = useWorkbenchStore.getState();
    const panel = screen.getByRole('region', { name: '详情' });
    const scroll = (top: number) => { panel.scrollTop = top; fireEvent.scroll(panel); };
    scroll(111);
    act(() => state.navigateInspector({ kind: 'entity', id: 'ent-a' }));
    expect(panel.scrollTop).toBe(0);
    scroll(222);
    act(() => state.navigateInspector({ kind: 'source', id: source.id }));
    expect(panel.scrollTop).toBe(0);
    expect(historyButton('后退')).toHaveAttribute('title', '张伟');
    fireEvent.click(historyButton('后退'));
    expect(panel.scrollTop).toBe(222);
    expect(historyButton('前进')).toHaveAttribute('title', source.title);
    fireEvent.click(historyButton('前进'));
    expect(panel.scrollTop).toBe(0);
    fireEvent.click(historyButton('后退'));
    fireEvent.click(historyButton('后退'));
    expect(panel.scrollTop).toBe(111);
  });

  it('shows the active context heading before and after navigating [09]', () => {
    render(<RightInspector />);
    const nav = within(screen.getByRole('group', { name: '检查器导航' }));
    const heading = (name: string) => screen.getByRole('heading', { name, level: 2 });
    const { navigateInspector } = useWorkbenchStore.getState();
    expect(heading('案件概况')).toBeVisible();
    expect(nav.queryAllByRole('button')).toHaveLength(0);

    act(() => navigateInspector({ kind: 'entity', id: 'ent-a' }));
    expect(heading('实体详情')).toBeVisible();
    expect(nav.getByRole('button', { name: '定位' })).toHaveAttribute('title', '定位画布');

    act(() => navigateInspector({ kind: 'source', id: source.id }));
    expect(heading('信源详情')).toBeVisible();
    expect(nav.queryByRole('button', { name: '定位' })).not.toBeInTheDocument();
    const back = nav.getByRole('button', { name: '后退' });
    back.focus();
    fireEvent.click(back);
    expect(heading('实体详情')).toBeVisible();
    expect(back).toHaveFocus();
    expect(nav.getByRole('button', { name: '前进' })).toBeEnabled();
    fireEvent.click(back);
    expect(heading('案件概况')).toBeVisible();
  });

  it.each([
    [{ kind: 'case' }, '案件概况'],
    [{ kind: 'entity', id: 'ent-a' }, '实体详情'],
    [{ kind: 'relation', id: 'r-1' }, '关系详情'],
    [{ kind: 'source', id: source.id }, '信源详情'],
    [{ kind: 'review', id: 'review-2' }, '复核详情'],
    [{ kind: 'multi_entity', ids: ['ent-a', 'ent-b'] }, '实体集合'],
    [{ kind: 'multi_relation', ids: ['r-1', 'r-2'] }, '关系对比'],
    [{ kind: 'mixed_selection', entityIds: ['ent-a'], relationIds: ['r-1'] }, '混合选择'],
    [{ kind: 'path', query: { fromId: 'ent-a', toId: 'ent-b', includeHistory: true, includeHypotheses: false } }, '关联路径'],
  ] satisfies [InspectorNavEntry, string][])('shares one detail header for %j [09]', (entry, title) => {
    setSnapshot(makeSnapshot({ reviews: [proposal()] }));
    useWorkbenchStore.getState().navigateInspector(entry);
    const { container } = render(<RightInspector onClose={vi.fn()} />);
    const header = within(container.querySelector('.vt-detail-pane > header')!);
    expect(header.getAllByRole('heading')).toEqual([header.getByRole('heading', { name: title, level: 2 })]);
    expect(header.getAllByRole('button').at(-1)).toHaveAccessibleName('关闭详情');
    expect(screen.getByRole('region', { name: '详情' })).toBeVisible();
  });

  it('keeps the fallback detail title and close action without a snapshot [09]', () => {
    useWorkbenchStore.setState({ snapshot: null });
    const onClose = vi.fn();
    render(<RightInspector onClose={onClose} />);
    expect(screen.getByRole('heading', { name: '详情', level: 2 })).toBeVisible();
    expect(screen.getByRole('region', { name: '详情' })).toBeVisible();
    expect(screen.queryByRole('group', { name: '检查器导航' })).not.toBeInTheDocument();
    fireEvent.click(button('关闭详情'));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('jumps to a future relation start and preserves the canvas filters', () => {
    const state = useWorkbenchStore.getState();
    setSnapshot(makeSnapshot({ relations: [makeRelation({ display_valid_at_ts: start + 100 })] }));
    state.navigateInspector({ kind: 'relation', id: 'r-1' });
    render(<RightInspector />);
    fireEvent.click(button('跳到起始时间'));
    expect(useWorkbenchStore.getState().asOfTs).toBe(start + 100);
    expect(useWorkbenchStore.getState().filters).toBe(state.filters);
    expect(screen.queryByRole('button', { name: '跳到起始时间' })).toBeNull();
  });

  it('reveals only excluded endpoints, preserving previous reveals and respecting relation filters', () => {
    const state = useWorkbenchStore.getState();
    state.setFilters({ entityTypes: { ...state.filters.entityTypes, Organization: false }, verification: 'verified' });
    state.setManuallyRevealedEntityIds(new Set(['ent-c']));
    state.navigateInspector({ kind: 'relation', id: 'r-1' });
    render(<RightInspector />);
    expect(screen.getByText('当前关系筛选条件下不显示此关系')).toBeVisible();
    expect(screen.queryByRole('button', { name: '临时显示' })).toBeNull();
    act(() => state.setFilters({ verification: 'any' }));
    fireEvent.click(button('临时显示'));
    expect(useWorkbenchStore.getState().manuallyRevealedEntityIds).toEqual(new Set(['ent-c', 'ent-b']));
    expect(screen.queryByRole('button', { name: '临时显示' })).toBeNull();
    expect(useWorkbenchStore.getState().filters.entityTypes.Organization).toBe(false);
  });

  it.each([
    { label: 'hidden entity', kind: 'entity', id: 'ent-a', hiddenEntity: true, hiddenRelation: false },
    { label: 'relation with hidden endpoint', kind: 'relation', id: 'r-1', hiddenEntity: true, hiddenRelation: false },
    { label: 'hidden relation', kind: 'relation', id: 'r-1', hiddenEntity: false, hiddenRelation: true },
  ] as const)('locates $label only when unfaded, including path unlock [F2]', ({
    kind, id, hiddenEntity, hiddenRelation,
  }) => {
    const snapshot = makeSnapshot();
    snapshot.entities[0].hidden = hiddenEntity;
    snapshot.relations[0].hidden = hiddenRelation;
    setSnapshot(snapshot);
    const target = { kind, id };
    const { inspectTarget, setFilters, setPathOptions } = useWorkbenchStore.getState();
    inspectTarget(target, true);
    render(<RightInspector />);
    const nav = within(screen.getByRole('group', { name: '检查器导航' }));
    const locate = () => nav.queryByRole('button', { name: '定位' });
    expect(locate()).toBeNull();
    expect(useWorkbenchStore.getState()).toMatchObject({
      inspectionTarget: target,
      selectedEntityIds: kind === 'entity' ? [id] : [],
      selectedRelationIds: kind === 'relation' ? [id] : [],
    });
    fireEvent.click(historyButton('后退'));
    fireEvent.click(historyButton('前进'));
    expect(useWorkbenchStore.getState().inspectionTarget).toEqual(target);
    expect(locate()).toBeNull();

    act(() => setFilters({ hiddenObjects: 'omit' }));
    expect(locate()).toBeNull();
    const omitted = screen.getByText('对象已隐藏，当前画布不显示');
    expect(omitted).toBeVisible();
    expect(within(omitted.closest('[role="status"]') as HTMLElement).getByRole('button', { name: '恢复' })).toBeEnabled();

    act(() => useWorkbenchStore.setState({
      pathQuery: { fromId: 'ent-a', toId: 'ent-b', includeHistory: true, includeHypotheses: false, includeHidden: false },
    }));
    expect(locate()).toBeNull();
    act(() => setPathOptions({ includeHidden: true }));
    expect(screen.queryByText('对象已隐藏，当前画布不显示')).toBeNull();
    fireEvent.click(nav.getByRole('button', { name: '定位' }));
    expect(useWorkbenchStore.getState().inspectorFocus).toEqual(target);
  });

  it('locates a visible historical relation [F2][F3]', () => {
    setSnapshot(makeSnapshot({ relations: [makeRelation({ display_valid_at_ts: start - 200, invalid_at_ts: start - 100 })] }));
    const target = { kind: 'relation', id: 'r-1' } as const;
    useWorkbenchStore.getState().inspectTarget(target, true);
    render(<RightInspector />);
    fireEvent.click(historyButton('定位'));
    expect(useWorkbenchStore.getState().inspectorFocus).toEqual(target);
  });

  it('restores hidden endpoints and the relation only in writable detail', async () => {
    const snapshot = makeSnapshot();
    snapshot.entities[0].hidden = true;
    snapshot.relations[0].hidden = true;
    const updateVisibility = vi.fn().mockResolvedValue(2);
    useWorkbenchStore.setState({ snapshot, updateVisibility });
    useWorkbenchStore.getState().setFilters({ hiddenObjects: 'omit' });
    useWorkbenchStore.getState().navigateInspector({ kind: 'relation', id: 'r-1' });
    const view = render(<RightInspector readOnly />);
    expect(screen.getByText('对象已隐藏，当前画布不显示')).toBeVisible();
    expect(screen.queryByRole('button', { name: '恢复' })).toBeNull();
    view.rerender(<RightInspector />);
    await act(async () => fireEvent.click(button('恢复')));
    expect(updateVisibility).toHaveBeenCalledWith(snapshot.case.id, {
      version: snapshot.version, entities: [{ id: 'ent-a', hidden: false }], relations: [{ id: 'r-1', hidden: false }],
    });
  });
});

import { makeEntity, makeRelation, makeSnapshot, unauthenticatedAccount, resetStore, renderCaseApp } from './harness';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { GraphCanvas } from '../../canvas/GraphCanvas';
import { CaseDirectory } from '../../cases/CaseDirectory';
import { useWorkbenchStore } from '../../store/workbenchStore';
import { LeftPanel } from '../LeftPanel';
import { TopBar } from '../TopBar';

describe('VeriTrace M2 Panels & Modals', () => {
  it('keeps fixture and explicitly read-only browsing available [M2][F1]', () => {
    const navigate = vi.fn();
    const onTogglePreview = vi.fn();
    const onOpenDraft = vi.fn();
    const onJumpToEntity = vi.fn();
    resetStore({ appMode: 'fixture' });

    const directory = render(<CaseDirectory navigate={navigate} account={unauthenticatedAccount} />);
    expect(screen.getByText('VeriTrace')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '新建案件' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索案件' }), {
      target: { value: 'Asia/Shanghai' },
    });
    fireEvent.click(screen.getByRole('link', { name: /示例调查案件/ }));
    expect(navigate).toHaveBeenCalledWith('/cases/case-1');
    directory.unmount();

    const onOpenSettings = vi.fn();
    const content = (readOnly: boolean) => (
      <>
        <TopBar navigate={navigate} onOpenSettings={onOpenSettings} onTogglePreview={onTogglePreview} />
        <LeftPanel onJumpToEntity={onJumpToEntity} onOpenDraft={onOpenDraft} readOnly={readOnly} />
      </>
    );
    const workbench = render(content(false));
    expect(screen.getByRole('status', { name: '离线演示 · 只读' })).toBeInTheDocument();
    expect(screen.getByRole('status', { name: '离线演示 · 只读' }).nextElementSibling)
      .toContainElement(screen.getByRole('status', { name: '实时连接已建立' }));
    expect(screen.queryByRole('button', { name: '添加信源' })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: /信源等级/ })).not.toBeInTheDocument();
    const left = within(screen.getByRole('complementary', { name: '对象浏览器' }));
    const sources = left.getByRole('button', { name: '信源 3' });
    const entities = left.getByRole('button', { name: '实体 2' });
    const relations = left.getByRole('button', { name: '关系 2' });
    expect(sources).toHaveAttribute('aria-expanded', 'true');
    expect(entities).toHaveAttribute('aria-expanded', 'true');
    expect(relations).toHaveAttribute('aria-expanded', 'true');
    const searchInput = left.getByRole('searchbox', { name: '搜索信源、实体或关系' });
    fireEvent.change(searchInput, { target: { value: '中断笔录' } });
    expect(left.getByRole('button', { name: /中断笔录/ })).toBeInTheDocument();
    expect(left.queryByRole('button', { name: '继续摄入' })).not.toBeInTheDocument();
    fireEvent.change(searchInput, { target: { value: '待复核' } });
    expect(left.getByText('图片草稿 #draft-12')).toBeInTheDocument();
    expect(left.queryByText('待复核')).not.toBeInTheDocument();
    expect(left.queryByRole('button', { name: '图片草稿 #draft-12' })).not.toBeInTheDocument();

    fireEvent.change(searchInput, { target: { value: 'Ning' } });
    const personGroup = left.getByRole('button', { name: '人物 1', expanded: true });
    const personRow = left.getByRole('button', { name: '周工' });
    expect(personRow).toHaveTextContent(/^周工$/);
    expect(personRow.querySelector('svg')).toBeNull();
    expect(personGroup.querySelectorAll('svg')).toHaveLength(2);
    fireEvent.keyDown(searchInput, { key: 'Enter', isComposing: true });
    expect(onJumpToEntity).not.toHaveBeenCalled();
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    expect(onJumpToEntity).toHaveBeenCalledWith('ent-1');

    act(() => useWorkbenchStore.setState({ appMode: 'live' }));
    workbench.rerender(content(true));
    fireEvent.change(searchInput, { target: { value: '官方年报' } });
    expect(screen.getByRole('button', { name: /官方年报/ })).toBeEnabled();
    expect(screen.queryByRole('button', { name: '添加信源' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /登录|注册/ })).not.toBeInTheDocument();
    expect(onOpenDraft).not.toHaveBeenCalled();
    workbench.rerender(content(false));
    fireEvent.change(searchInput, { target: { value: '待复核' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    expect(onOpenDraft).toHaveBeenCalledWith('draft-12345678');
  });

  it.each(['Enter', 'Escape'])('[F2][09] keeps object search inert on an IME %s with keyCode 229', key => {
    const onJumpToEntity = vi.fn();
    resetStore();
    render(<LeftPanel onJumpToEntity={onJumpToEntity} />);
    const search = screen.getByRole('searchbox', { name: '搜索信源、实体或关系' });
    act(() => useWorkbenchStore.getState().inspectTarget({ kind: 'entity', id: 'ent-2' }, true));
    fireEvent.change(search, { target: { value: 'Ning' } });
    const before = useWorkbenchStore.getState().inspectionTarget;
    fireEvent.keyDown(search, { key, isComposing: false, keyCode: 229 });
    expect(onJumpToEntity).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().inspectionTarget).toBe(before);
    fireEvent.keyDown(search, { key });
    if (key === 'Enter') expect(onJumpToEntity).toHaveBeenCalledExactlyOnceWith('ent-1');
    else expect(useWorkbenchStore.getState().inspectionTarget).toBeNull();
  });

  it('[F2][F3][09] hides the sidebars while keeping the canvas, search and inspection in place', async () => {
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', { getItem: () => null, setItem });
    const snapshot = makeSnapshot();
    snapshot.sources[0] = { ...snapshot.sources[0], status: 'extracting', current_chunk: 1 };
    vi.mocked(GraphCanvas).mockReturnValue(<div data-testid="current-canvas" />);
    renderCaseApp(snapshot);
    const toggle = await screen.findByRole('button', { name: /预览$/ });
    const search = screen.getByRole('searchbox', { name: '搜索信源、实体或关系' });
    const canvas = screen.getByTestId('current-canvas');
    act(() => useWorkbenchStore.getState().inspectTarget({ kind: 'entity', id: 'ent-1' }, true));
    fireEvent.change(search, { target: { value: 'Ning' } });
    search.focus();
    const context = useWorkbenchStore.getState().inspectionTarget;
    expect(setItem).toHaveBeenCalledOnce();
    setItem.mockClear();
    expect(screen.getByRole('button', { name: '重命名案件' })).toBeVisible();
    expect(screen.getByRole('button', { name: /^导入托盘/ })).toBeEnabled();

    fireEvent.click(toggle);
    expect(screen.queryAllByRole('complementary')).toHaveLength(0);
    expect(screen.getByRole('button', { name: '退出预览', pressed: true })).toBe(toggle);
    expect(toggle).toHaveAttribute('title', '退出预览');
    expect(toggle).toHaveFocus();
    expect(screen.getByText(snapshot.case.name)).toBeVisible();
    expect(screen.getByRole('status', { name: '预览中' })).toBeVisible();
    expect(screen.getByRole('button', { name: '案件设置' })).toBeVisible();
    expect(screen.queryByRole('button', { name: '外观' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '切换案件' })).not.toBeInTheDocument();
    expect(screen.queryByRole('status', { name: '实时连接已建立' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '重命名案件' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^导入托盘/ })).not.toBeInTheDocument();
    fireEvent.keyDown(toggle, { key: 'k', metaKey: true });
    expect(toggle).toHaveFocus();
    expect(useWorkbenchStore.getState()).toMatchObject({
      leftPanelOpen: true, rightPanelOpen: true, selectedEntityIds: ['ent-1'],
    });
    expect(useWorkbenchStore.getState().inspectionTarget).toBe(context);
    expect(screen.getByTestId('current-canvas')).toBe(canvas);

    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: '预览', pressed: false })).toBe(toggle);
    expect(toggle).toHaveAttribute('title', '预览');
    expect(toggle).toHaveFocus();
    expect(screen.getByRole('complementary', { name: '检查器面板' })).toBeVisible();
    expect(screen.getByRole('searchbox', { name: '搜索信源、实体或关系' })).toBe(search);
    expect(search).toHaveValue('Ning');
    expect(screen.getByTestId('current-canvas')).toBe(canvas);
    expect(setItem).not.toHaveBeenCalled();
  });

  it('[F2][09] leaves a removed review pruned and keeps the browser collapsed in preview', async () => {
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ leftPanelOpen: false }), setItem });
    const snapshot = makeSnapshot();
    renderCaseApp(snapshot, { leftPanelOpen: false, activeReviewId: 'conf-1' });
    const toggle = await screen.findByRole('button', { name: /预览$/ });
    fireEvent.click(toggle);
    act(() => useWorkbenchStore.setState({
      snapshot: { ...snapshot, version: snapshot.version + 1, reviews: snapshot.reviews.filter(item => item.id !== 'conf-1') },
    }));
    expect(useWorkbenchStore.getState().activeReviewId).toBeNull();
    fireEvent.keyDown(toggle, { key: 'k', ctrlKey: true });
    expect(useWorkbenchStore.getState().leftPanelOpen).toBe(false);

    fireEvent.click(toggle);
    expect(screen.getByRole('complementary', { name: '已收起的对象浏览器' })).toBeVisible();
    expect(useWorkbenchStore.getState().activeReviewId).toBeNull();
    expect(setItem).not.toHaveBeenCalled();
  });

  it('expands all top-level object groups even with zero results [M2][F2]', () => {
    resetStore({ snapshot: { ...makeSnapshot(), sources: [], entities: [], relations: [] }, drafts: [] });
    render(<LeftPanel onJumpToEntity={vi.fn()} />);

    const left = within(screen.getByRole('complementary', { name: '对象浏览器' }));
    for (const name of ['信源 0', '实体 0', '关系 0']) {
      expect(left.getByRole('button', { name, expanded: true })).toBeInTheDocument();
    }
  });

  it('browses sources and opens their inspector entries [M2][F1][F2][F4]', () => {
    const previewSourceDeletion = vi.fn();
    resetStore({ previewSourceDeletion, drafts: [], rightPanelOpen: false });

    render(<>
      <TopBar navigate={vi.fn()} onOpenSettings={vi.fn()} onTogglePreview={vi.fn()} />
      <LeftPanel onJumpToEntity={vi.fn()} />
    </>);

    const left = within(screen.getByRole('complementary', { name: '对象浏览器' }));
    expect(left.queryByText('重点核查股权结构与关联交易。')).not.toBeInTheDocument();
    expect(left.queryByText('待复核队列')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '待复核 2' })).toBeVisible();
    const categories = within(left.getByRole('group', { name: '信源类别' }));
    const [documents, images, notes] = categories.getAllByRole('button');
    expect(documents).toHaveAccessibleName('文档 1');
    expect(images).toHaveAccessibleName('图片 0');
    expect(notes).toHaveAccessibleName('笔记 1');
    for (const category of [documents, images, notes]) expect(category).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(documents);
    const sourceRow = left.getByRole('button', { name: '官方年报 T1', pressed: false });
    expect(within(sourceRow).getByText('T1')).toHaveAttribute('data-tier', '1');
    expect(left.queryByRole('combobox', { name: /信源等级/ })).not.toBeInTheDocument();
    fireEvent.click(sourceRow);
    expect(sourceRow).toHaveAttribute('aria-pressed', 'true');
    expect(useWorkbenchStore.getState()).toMatchObject({ selectedSourceId: 'src-1', rightPanelOpen: true });
    expect(previewSourceDeletion).not.toHaveBeenCalled();
    expect(left.queryByRole('button', { name: /删除信源/ })).not.toBeInTheDocument();
    fireEvent.click(documents);
    fireEvent.click(notes);
    expect(left.queryByText('官方年报')).not.toBeInTheDocument();
    const noteRow = left.getByRole('button', { name: '中断笔录 T2', pressed: false });
    expect(within(noteRow).getByText('T2')).toHaveAttribute('data-tier', '2');
    fireEvent.click(noteRow);
    expect(useWorkbenchStore.getState().selectedSourceId).toBe('src-2');

    expect(left.queryByText('画布筛选')).not.toBeInTheDocument();
  });

  it('preserves the selected source row through progress and automatic tier updates [F1][F2]', () => {
    const snapshot = makeSnapshot();
    const pending = { ...snapshot.sources[0], id: 'fresh-src', title: '新建来源',
      tier_origin: 'pending' as const, status: 'extracting' as const, current_chunk: 1 };
    resetStore({ snapshot, drafts: [] });
    useWorkbenchStore.setState({ sourceById: { [pending.id]: pending } });
    render(<LeftPanel onJumpToEntity={vi.fn()} />);

    const left = within(screen.getByRole('complementary', { name: '对象浏览器' }));
    const documents = left.getByRole('button', { name: '文档 2' });
    fireEvent.click(documents);
    const row = left.getByRole('button', { name: pending.title });
    fireEvent.click(row);
    expect(row).toHaveAttribute('aria-pressed', 'true');
    expect(useWorkbenchStore.getState().selectedSourceId).toBe(pending.id);
    const assessed = { ...pending, reliability_tier: 3 as const, tier_origin: 'automatic' as const, tier_reason: '依据原始记录' };
    act(() => useWorkbenchStore.setState({ sourceById: { [pending.id]: assessed } }));
    expect(left.getByRole('button', { name: '新建来源 T3', pressed: true })).toBe(row);
    expect(documents).toHaveAttribute('aria-expanded', 'true');
    expect(left.queryByText(assessed.tier_reason)).not.toBeInTheDocument();
  });

  it('matches relation visibility after a shared manual entity reveal [M2][F2]', () => {
    const onJumpToRelation = vi.fn();
    resetStore({ asOfTs: 1_711_000_000_000 });
    useWorkbenchStore.getState().setFilters({ entityTypes: { Organization: false }, showHistory: false });

    render(<LeftPanel onJumpToEntity={vi.fn()} onJumpToRelation={onJumpToRelation} />);

    const scope = within(screen.getByRole('group', { name: '关系范围' }));
    expect(scope.getByRole('button', { name: '当前可见 0' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(scope.getByRole('button', { name: '全部范围 2' }));
    fireEvent.click(screen.getByRole('button', { name: '其他类型 2', expanded: false }));
    const leads = screen.getByRole('button', { name: '周工 其他类型（负责） 研究院 · 已证实' });
    const invested = screen.getByRole('button', { name: '周工 其他类型（投资） 研究院 · 待核实' });
    expect(leads).toHaveAccessibleDescription(/画布隐藏/);
    expect(invested).toHaveAccessibleDescription(/画布隐藏/);

    act(() => useWorkbenchStore.getState().setManuallyRevealedEntityIds(new Set(['ent-2'])));
    expect(scope.getByRole('button', { name: '当前可见 1' })).toBeInTheDocument();
    expect(leads).not.toHaveAccessibleDescription(/画布隐藏/);
    expect(invested).toHaveAccessibleDescription(/画布隐藏/);
    fireEvent.click(invested);
    expect(onJumpToRelation).not.toHaveBeenCalled();
    fireEvent.click(leads);
    expect(onJumpToRelation).toHaveBeenCalledExactlyOnceWith('rel-1');

    act(() => useWorkbenchStore.getState().setManuallyRevealedEntityIds(new Set()));
    expect(scope.getByRole('button', { name: '当前可见 0' })).toBeInTheDocument();
    expect(leads).toHaveAccessibleDescription(/画布隐藏/);
    fireEvent.click(scope.getByRole('button', { name: '当前可见 0' }));
    expect(leads).not.toBeInTheDocument();
  });

  it('ranks, highlights and opens object matches with the search keyboard [F2][09]', () => {
    const snapshot = makeSnapshot();
    snapshot.entities = [
      makeEntity({ id: 'ent-3', name: '库房', type: 'Location', aliases: ['Atlas仓库'] }),
      makeEntity({ id: 'ent-2', name: '旧Atlas码头', type: 'Location' }),
      makeEntity({ id: 'ent-1', name: 'Atlas基地', type: 'Location' }),
    ];
    snapshot.relations = [makeRelation({ id: 'rel-1', relation_type: 'CUSTOM_LINK', predicate: '相邻' })];
    snapshot.sources = [{ ...snapshot.sources[0], title: 'Atlas记录' }];
    const onJumpToEntity = vi.fn();
    resetStore({ snapshot, drafts: [] });
    render(<LeftPanel onJumpToEntity={onJumpToEntity} />);

    const browser = within(screen.getByRole('complementary', { name: '对象浏览器' }));
    const search = browser.getByRole('searchbox');
    search.focus();
    fireEvent.change(search, { target: { value: 'aTlAs' } });
    expect(browser.getByRole('status')).toHaveTextContent('匹配 5 项');
    expect(browser.getAllByRole('listitem').map((row) => row.querySelector('button'))).toEqual([
      browser.getByRole('button', { name: 'Atlas基地' }),
      browser.getByRole('button', { name: '旧Atlas码头' }),
      browser.getByRole('button', { name: '库房' }),
      browser.getByRole('button', { name: 'Atlas基地 其他类型（相邻） 旧Atlas码头 · 待核实' }),
      browser.getByRole('button', { name: 'Atlas记录 T1' }),
    ]);
    expect(browser.getAllByRole('listitem').every((row) => row.querySelector('mark')?.textContent === 'Atlas')).toBe(true);
    const other = browser.getByRole('button', { name: 'Atlas基地 其他类型（相邻） 旧Atlas码头 · 待核实' });
    expect(other.getAttribute('aria-label')).not.toContain('CUSTOM_LINK');
    expect(other.getAttribute('title')).not.toContain('CUSTOM_LINK');
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(onJumpToEntity).toHaveBeenLastCalledWith('ent-1');

    fireEvent.keyDown(search, { key: 'ArrowDown' });
    const options = within(browser.getByRole('listbox', { name: '搜索结果' }));
    const active = options.getByRole('option', { name: '旧Atlas码头', selected: true });
    expect(search).toHaveAttribute('aria-activedescendant', active.id);
    expect(search).toHaveFocus();
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(onJumpToEntity).toHaveBeenLastCalledWith('ent-2');
    fireEvent.keyDown(search, { key: 'ArrowUp' });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(onJumpToEntity.mock.calls).toEqual([['ent-1'], ['ent-2'], ['ent-1']]);
  });

  it('offers one switch when all object matches are outside the visible scope [F2][09]', () => {
    const snapshot = makeSnapshot();
    snapshot.entities[0] = { ...snapshot.entities[0], name: '匿名证人', display_name: null, hidden: true };
    snapshot.relations = [makeRelation({ id: 'rel-1', statement: '匿名证人作证' })];
    snapshot.sources = [{ ...snapshot.sources[0], title: '证人笔录' }];
    const onJumpToEntity = vi.fn();
    resetStore({ snapshot, drafts: [] });
    useWorkbenchStore.getState().setFilters({ hiddenObjects: 'omit' });
    render(<LeftPanel onJumpToEntity={onJumpToEntity} />);

    const browser = within(screen.getByRole('complementary', { name: '对象浏览器' }));
    const search = browser.getByRole('searchbox');
    const switchScope = () => browser.queryByRole('button', { name: /个匹配在全部范围/ });
    fireEvent.change(search, { target: { value: '无匹配字样' } });
    expect(switchScope()).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: '证人' } });
    expect(browser.getByRole('status')).toHaveTextContent('匹配 1 项');
    expect(switchScope()).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: '匿名证人' } });
    expect(browser.getByRole('button', { name: '2 个匹配在全部范围 · 切换' })).toBe(switchScope());
    fireEvent.click(switchScope()!);
    expect(browser.getByRole('status')).toHaveTextContent('匹配 2 项');
    expect(switchScope()).not.toBeInTheDocument();
    expect(browser.getByRole('button', { name: '匿名证人' })).toHaveAttribute('data-canvas-hidden', 'true');
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(useWorkbenchStore.getState().inspectionTarget).toEqual({ kind: 'entity', id: 'ent-1' });
    expect(onJumpToEntity).not.toHaveBeenCalled();
  });

  it('describes failed and partial sources without exposing raw reasons [F1][09]', () => {
    const snapshot = makeSnapshot();
    const [document, partial] = snapshot.sources;
    snapshot.sources = [
      document,
      { ...document, id: 'failed', title: '失败文档', status: 'failed', error: 'binary_text_rejected' },
      { ...partial, error: '__proto__' },
    ];
    resetStore({ snapshot, drafts: [] });
    render(<LeftPanel onJumpToEntity={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: '文档 2' }));
    fireEvent.click(screen.getByRole('button', { name: '笔记 1' }));
    const failed = screen.getByRole('button', { name: '失败文档 T1' });
    const incomplete = screen.getByRole('button', { name: '中断笔录 T2' });
    expect(failed.querySelector('[data-source-attention="failed"]')).toBeInTheDocument();
    expect(failed).toHaveAccessibleDescription('处理失败，可续跑 · 文本文档含有二进制内容，请重新选择文本文件。');
    expect(incomplete.querySelector('[data-source-attention="partial"]')).toBeInTheDocument();
    expect(incomplete).toHaveAccessibleDescription('部分完成，可续跑');
    expect(screen.getByRole('button', { name: '官方年报 T1' }).querySelector('[data-source-attention]')).toBeNull();
  });

  it('counts entity scopes by first appearance, type filters, manual reveals and alias matches [F2][F3][M2]', () => {
    const snapshot = makeSnapshot();
    const [person, organization] = snapshot.entities;
    const firstSeen = person.first_seen_ts;
    snapshot.entities[1] = { ...organization, first_seen_ts: firstSeen - 1 };
    snapshot.relations = [];
    resetStore({ snapshot, asOfTs: firstSeen - 1 });
    render(<LeftPanel onJumpToEntity={vi.fn()} />);

    const left = within(screen.getByRole('complementary', { name: '对象浏览器' }));
    const scope = within(left.getByRole('group', { name: '实体范围' }));
    const types = within(left.getByRole('group', { name: '实体类别' }));
    const visible = (count: number) => scope.getByRole('button', { name: `当前可见 ${count}` });
    const all = (count: number) => scope.getByRole('button', { name: `全部范围 ${count}` });

    expect(visible(1)).toHaveAttribute('aria-pressed', 'true');
    expect(all(2)).toHaveAttribute('aria-pressed', 'false');
    expect(types.getByRole('button', { name: '人物 0', expanded: false })).toBeInTheDocument();
    expect(types.getByRole('button', { name: '组织 1', expanded: false })).toBeInTheDocument();

    act(() => useWorkbenchStore.getState().setAsOfTs(firstSeen));
    expect(visible(2)).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(types.getByRole('button', { name: '人物 1', expanded: false }));
    expect(types.getByRole('button', { name: '周工' })).toHaveTextContent(/^周工$/);

    act(() => {
      const state = useWorkbenchStore.getState();
      state.setAsOfTs(firstSeen - 1);
      state.setFilters({ entityTypes: { Organization: false } });
    });
    expect(visible(0)).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(all(2));
    expect(all(2)).toHaveAttribute('aria-pressed', 'true');
    expect(types.getByRole('button', { name: '周工' })).toHaveAccessibleDescription(/画布隐藏/);
    fireEvent.click(types.getByRole('button', { name: '组织 1', expanded: false }));
    const organizationRow = types.getByRole('button', { name: '研究院' });
    expect(organizationRow).toHaveAccessibleDescription(/画布隐藏/);

    act(() => useWorkbenchStore.getState().setManuallyRevealedEntityIds(new Set([organization.id])));
    expect(visible(1)).toBeInTheDocument();
    expect(organizationRow).not.toHaveAccessibleDescription(/画布隐藏/);
    fireEvent.click(visible(1));
    expect(types.getByRole('button', { name: '研究院' })).toBeInTheDocument();
    expect(types.queryByRole('button', { name: '周工' })).not.toBeInTheDocument();
    act(() => useWorkbenchStore.getState().setManuallyRevealedEntityIds(new Set()));
    expect(visible(0)).toHaveAttribute('aria-pressed', 'true');

    fireEvent.change(left.getByRole('searchbox'), { target: { value: 'nInG' } });
    expect(all(1)).toBeInTheDocument();
    expect(types.queryByRole('button', { name: '周工' })).not.toBeInTheDocument();
    fireEvent.click(all(1));
    expect(types.getByRole('button', { name: '人物 1', expanded: true })).toBeInTheDocument();
    expect(types.getByRole('button', { name: '周工' })).toHaveTextContent(/^周工$/);
    expect(types.queryByRole('button', { name: '研究院' })).not.toBeInTheDocument();
  });

  it('groups searchable relations in four modes without changing canvas scope [F2][F3][F4][M2]', () => {
    const snapshot = makeSnapshot();
    snapshot.relations[0] = {
      ...snapshot.relations[0], relation_type: 'AFFILIATED_WITH', has_open_timeline_proposal: true,
    };
    snapshot.relations[1] = { ...snapshot.relations[1], modality: 'planned' };
    snapshot.entities.push(makeEntity({ id: 'ent-3', name: '浦东园区', type: 'Location', summary: '办公地点' }));
    snapshot.relations.push(
      makeRelation({
        id: 'rel-3', to_entity: 'ent-3', raw_to_entity: 'ent-3', relation_type: 'LOCATED_AT',
        statement: '周宁可能常驻浦东园区', modality: 'suspected', origin: 'manual', is_unsourced_hypothesis: true,
      }),
      makeRelation({
        id: 'rel-4', from_entity: 'ent-missing', to_entity: 'ent-3', raw_from_entity: 'ent-missing', raw_to_entity: 'ent-3',
        relation_type: '__proto__', statement: '研究院曾设于浦东园区', modality: 'denied', verification_state: 'refuted',
      }),
    );
    resetStore({ snapshot });
    render(<LeftPanel onJumpToEntity={vi.fn()} onJumpToRelation={vi.fn()} />);

    const left = within(screen.getByRole('complementary', { name: '对象浏览器' }));
    const person = left.getByRole('button', { name: '人物 1', expanded: false });
    const organization = left.getByRole('button', { name: '组织 1', expanded: false });
    for (const name of ['地点 1', '物品 0', '事件 0', '概念 0']) {
      expect(left.getByRole('button', { name, expanded: false })).toBeInTheDocument();
    }

    fireEvent.click(organization);
    expect(left.getByRole('button', { name: '组织 1', expanded: true })).toBeInTheDocument();
    expect(left.getByRole('button', { name: /研究院/ })).toBeInTheDocument();
    expect(left.queryByRole('button', { name: /周工/ })).not.toBeInTheDocument();
    expect(left.queryByRole('button', { name: /浦东园区/ })).not.toBeInTheDocument();
    fireEvent.click(left.getByRole('button', { name: '组织 1', expanded: true }));
    fireEvent.click(person);
    expect(left.getByRole('button', { name: /周工/ })).toBeInTheDocument();

    const scope = within(left.getByRole('group', { name: '关系范围' }));
    const switcher = within(left.getByRole('group', { name: '关系分组方式' }));
    expect(switcher.getAllByRole('button').map((mode) => mode.textContent))
      .toEqual(['类型', '口径', '核实', '冲突复核']);
    expect(switcher.getAllByRole('button', { pressed: true })).toEqual([switcher.getByRole('button', { name: '类型' })]);
    fireEvent.click(scope.getByRole('button', { name: '全部范围 4' }));

    const corroborated = '周工 归属与任职 研究院 · 已证实';
    const planned = '周工 其他类型（投资） 研究院 · 待核实';
    const speculative = '周工 位于 浦东园区 · 待核实';
    const refuted = 'ent-missing 其他类型（关联） 浦东园区 · 已证伪';
    const groups = within(left.getByRole('group', { name: '关系分类' }));
    const categories = [
      ['归属与任职 1', [corroborated]],
      ['位于 1', [speculative]],
      ['其他类型 2', [planned, refuted]],
    ] as const;
    const groupHeaders = () => groups.getAllByRole('button').filter((row) => row.hasAttribute('aria-expanded'));
    const expectGroups = (expected: ReadonlyArray<readonly [string, readonly string[]]>) => {
      expect(groupHeaders().map((row) => row.textContent)).toEqual(expected.map(([name]) => name));
      for (const [name, rowNames] of expected) {
        const header = groups.getByRole('button', { name });
        if (header.getAttribute('aria-expanded') === 'false') fireEvent.click(header);
        const rows = within(document.getElementById(header.getAttribute('aria-controls')!)!);
        expect(rows.getAllByRole('listitem')).toHaveLength(rowNames.length);
        for (const rowName of rowNames) {
          expect(rows.getByRole('button', { name: rowName })).toBeInTheDocument();
        }
      }
    };
    expectGroups(categories);
    expect(scope.getByRole('button', { name: '全部范围 4' })).toHaveAttribute('aria-pressed', 'true');
    expect(groups.getAllByRole('listitem')).toHaveLength(4);
    const expectNoRelationTier = (name: string) => {
      const row = groups.getByRole('button', { name });
      expect(row.querySelector('[data-tier]')).not.toBeInTheDocument();
      expect(row).not.toHaveTextContent(/\bT[123]\b/);
      expect(row.getAttribute('title')).not.toMatch(/\bT[123]\b/);
    };
    expectNoRelationTier(corroborated);
    expectNoRelationTier(planned);
    expect(groups.getByRole('button', { name: refuted })).toHaveAttribute('title', expect.stringContaining(refuted));
    expect(within(groups.getByRole('button', { name: refuted })).queryByText(/^T[123]$/)).not.toBeInTheDocument();
    for (const relation of snapshot.relations) {
      expect(groups.queryByText(relation.statement!)).not.toBeInTheDocument();
    }

    act(() => useWorkbenchStore.setState({
      snapshot: { ...snapshot, relations: snapshot.relations.map((relation) => relation.id === 'rel-2'
        ? { ...relation, best_source_tier: 1 }
        : relation) },
    }));
    expect(groupHeaders().map((row) => row.textContent)).toEqual(categories.map(([name]) => name));
    expect(groups.getAllByRole('listitem')).toHaveLength(4);
    expectNoRelationTier(planned);

    const changeGrouping = (name: string) => {
      const button = switcher.getByRole('button', { name });
      fireEvent.click(button);
      expect(switcher.getAllByRole('button', { pressed: true })).toEqual([button]);
      expect(scope.getByRole('button', { name: '全部范围 4', pressed: true })).toBeInTheDocument();
    };
    changeGrouping('口径');
    expectGroups([
      ['陈述 1', [corroborated]], ['计划 1', [planned]], ['否认 1', [refuted]], ['疑似 1', [speculative]],
    ]);
    expect(groups.queryByRole('button', { name: '其他类型 2' })).not.toBeInTheDocument();
    changeGrouping('核实');
    expectGroups([['已证实 1', [corroborated]], ['待核实 2', [planned, speculative]], ['已证伪 1', [refuted]]]);
    fireEvent.click(scope.getByRole('button', { name: /^当前可见/ }));
    expect(groupHeaders().map((row) => row.textContent)).toEqual(['已证实 1', '待核实 2']);
    fireEvent.click(scope.getByRole('button', { name: '全部范围 4' }));
    changeGrouping('冲突复核');
    expectGroups([
      ['主张冲突 1', [corroborated]],
      ['结束时间提议 2', [corroborated, planned]],
      ['无待复核 2', [speculative, refuted]],
    ]);
    expect(groups.getAllByRole('button', { name: corroborated })).toHaveLength(2);
    expect(left.getByRole('button', { name: '关系 4' })).toBeInTheDocument();
    expect(left.queryByRole('button', { name: /^仅人工猜想|^重置$/ })).not.toBeInTheDocument();

    const search = left.getByRole('searchbox');
    fireEvent.change(search, { target: { value: '人工猜想' } });
    expectGroups([['无待复核 1', [speculative]]]);
    const hypothesis = groups.getByRole('button', { name: speculative });
    expect(hypothesis).toHaveAccessibleDescription(/人工猜想/);
    expect(hypothesis).not.toHaveTextContent(/待核实|人工猜想/);
    fireEvent.change(search, { target: { value: '' } });
    changeGrouping('类型');
    expect(groupHeaders().every((row) => row.getAttribute('aria-expanded') === 'true')).toBe(true);
    for (const [value, group, row] of [
      ['投资', '其他类型 1', planned],
      ['位于', '位于 1', speculative],
      ['__proto__', '其他类型 1', refuted],
      ['其他类型', '其他类型 2', refuted],
    ]) {
      fireEvent.change(search, { target: { value } });
      expect(groupHeaders().map((header) => header.textContent)).toEqual([group]);
      expect(groups.getByRole('button', { name: group, expanded: true })).toBeInTheDocument();
      expect(groups.getByRole('button', { name: row })).toBeInTheDocument();
    }
  });
});

import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Profiler, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { makeCaseInfo, makeEntity, makeEvidence, makeRelation } from '../../api/__tests__/fixtures';
import type { Snapshot, Source } from '../../api/types';
import { buildTimelineScale } from '../../engine/temporal';
import { PathDetailView } from '../../inspector/PathDetailView';
import { selectSettledAsOfTs, selectSettledVisibleGraph } from '../../store/selectors/timeline';
import { selectVisibleGraph } from '../../store/selectors/visibleGraph';
import { DEFAULT_FILTERS, UI_STORAGE_KEY, useWorkbenchStore } from '../../store/workbenchStore';
import { TimelineConsole } from '../TimelineConsole';

afterEach(() => {
  cleanup();
  useWorkbenchStore.getState().resetSession();
});

it('reaches an off-grid expiry by scrubbing and by the last keyboard step [FE-06][F3]', async () => {
  const min = 1_700_000_000_000;
  const max = min + 90_000;
  const snapshot: Snapshot = {
    schema_version: '2.1', case: makeCaseInfo('case-1'), version: 1,
    entities: [makeEntity({ id: 'a', first_seen_ts: min }), makeEntity({ id: 'b', first_seen_ts: min })],
    relations: [makeRelation({ id: 'relation', from_entity: 'a', to_entity: 'b', valid_at_ts: min, display_valid_at_ts: min,
      invalid_at_ts: max })],
    reviews: [], sources: [], layout: { version: 0, positions: {} },
  };
  useWorkbenchStore.setState({ snapshot, asOfTs: min, filters: { ...DEFAULT_FILTERS, showHistory: false } });
  const { container } = render(<TimelineConsole expanded />);
  const slider = screen.getByTestId<HTMLInputElement>('timeline-slider');
  expect(slider.max).toBe(String(max));
  expect(slider.step).toBe('1');
  expect(screen.getByTestId('timeline-counts').textContent).toContain('关系 1/1');

  fireEvent.change(slider, { target: { value: slider.max } });
  await waitFor(() => expect(useWorkbenchStore.getState().asOfTs).toBe(max));
  expect(screen.getByTestId('timeline-counts').textContent).toContain('关系 0/1');

  fireEvent.change(slider, { target: { value: String(min + 60_000) } });
  await waitFor(() => expect(useWorkbenchStore.getState().asOfTs).toBe(min + 60_000));
  const thumbPosition = (slider.valueAsNumber - Number(slider.min)) / (Number(slider.max) - Number(slider.min)) * 100;
  const needle = container.querySelector<HTMLElement>('.vt-timeline-needle');
  expect(thumbPosition).toBeCloseTo(66.67, 1);
  expect(Number.parseFloat(needle?.style.left ?? '')).toBeCloseTo(66.67, 1);
  fireEvent.keyDown(slider, { key: 'ArrowRight' });
  expect(useWorkbenchStore.getState().asOfTs).toBe(max);

  fireEvent.keyDown(slider, { key: 'ArrowDown' });
  expect(useWorkbenchStore.getState().asOfTs).toBe(min);
  fireEvent.keyDown(slider, { key: 'ArrowUp' });
  expect(useWorkbenchStore.getState().asOfTs).toBe(max);
  fireEvent.keyDown(slider, { key: 'PageDown' });
  expect(useWorkbenchStore.getState().asOfTs).toBe(min);
  fireEvent.keyDown(slider, { key: 'PageUp' });
  expect(useWorkbenchStore.getState().asOfTs).toBe(max);
  fireEvent.keyDown(slider, { key: 'Home' });
  expect(useWorkbenchStore.getState().asOfTs).toBe(min);
  fireEvent.keyDown(slider, { key: 'End' });
  expect(useWorkbenchStore.getState().asOfTs).toBe(max);
});

const day = 86_400_000;
const start = Date.UTC(2025, 0, 1);

function timelineSnapshot(): Snapshot {
  return {
    schema_version: '2.1', case: { ...makeCaseInfo(), timezone: 'UTC' }, version: 1,
    entities: [makeEntity({ id: 'a', name: '档案', first_seen_ts: start }),
      makeEntity({ id: 'b', first_seen_ts: start + 40 * day })],
    relations: [
      makeRelation({ id: 'old', from_entity: 'a', to_entity: 'a', display_valid_at_ts: start }),
      makeRelation({ id: 'new', from_entity: 'a', to_entity: 'a', display_valid_at_ts: start + 10 * day,
        invalid_at_ts: start + 11 * day, statement: '档案纳入调查', has_open_conflict: true }),
    ],
    timeline: {
      min_ts: start, max_ts: start + 40 * day, milestones: [],
    },
    reviews: [], sources: [], layout: { version: 0, positions: {} },
  };
}

const button = (name: string) => screen.getByRole('button', { name });

function stubCursorStorage() {
  const entries = new Map<string, string>();
  const storage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => entries.set(key, value)),
  };
  vi.stubGlobal('localStorage', storage);
  return storage;
}

it('coalesces 30 drag frames, freezes the path inspector and persists only on release [F3][10]', () => {
  const snapshot = timelineSnapshot();
  snapshot.relations.push(makeRelation({ id: 'path', from_entity: 'a', to_entity: 'b', display_valid_at_ts: start }));
  const pathQuery = { fromId: 'a', toId: 'b', includeHistory: true, includeHypotheses: false };
  const originalSetAsOf = useWorkbenchStore.getState().setAsOfTs;
  const setAsOfTs = vi.fn(originalSetAsOf);
  const pathCommits = vi.fn();
  const { setItem: writes } = stubCursorStorage();
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
  try {
    useWorkbenchStore.getState().resetSession(null);
    useWorkbenchStore.setState({ snapshot, activeCaseId: snapshot.case.id, asOfTs: start, setAsOfTs, pathQuery });
    render(<>
      <TimelineConsole expanded />
      <Profiler id="path" onRender={pathCommits}><PathDetailView snapshot={snapshot} pathQuery={pathQuery} /></Profiler>
    </>);
    fireEvent.click(button('事件时间'));
    const slider = screen.getByTestId<HTMLInputElement>('timeline-slider');
    Object.assign(slider, { setPointerCapture: vi.fn() });
    fireEvent(slider, Object.assign(new MouseEvent('pointerdown', { bubbles: true, button: 0 }), {
      isPrimary: true, pointerId: 1,
    }));
    expect(useWorkbenchStore.getState().isScrubbing).toBe(true);
    pathCommits.mockClear();
    const settledGraph = selectSettledVisibleGraph(useWorkbenchStore.getState());

    for (let frame = 1; frame <= 30; frame++) {
      fireEvent.change(slider, { target: { value: String(start + frame * day - 1000) } });
      fireEvent.change(slider, { target: { value: String(start + frame * day) } });
      expect(setAsOfTs).toHaveBeenCalledTimes(frame - 1);
      act(() => vi.advanceTimersToNextFrame());
      expect(setAsOfTs).toHaveBeenCalledTimes(frame);
      expect(setAsOfTs).toHaveBeenLastCalledWith(start + frame * day);
      const state = useWorkbenchStore.getState();
      const liveGraph = selectVisibleGraph(state);
      expect(selectSettledVisibleGraph(state)).toBe(settledGraph);
      expect(selectVisibleGraph(state)).toBe(liveGraph);
      expect(selectSettledAsOfTs(state)).toBe(start);
    }
    expect(writes).not.toHaveBeenCalled();
    expect(pathCommits).not.toHaveBeenCalled();

    const finalTs = start + 31 * day;
    fireEvent.change(slider, { target: { value: String(finalTs) } });
    fireEvent.pointerUp(slider);
    expect(setAsOfTs).toHaveBeenCalledTimes(30);
    expect(selectSettledAsOfTs(useWorkbenchStore.getState())).toBe(finalTs);
    expect(pathCommits).toHaveBeenCalledTimes(1);
    expect(writes).toHaveBeenCalledExactlyOnceWith(UI_STORAGE_KEY, JSON.stringify({
      timelineTsByCase: { [snapshot.case.id]: finalTs },
    }));
  } finally {
    cleanup();
    useWorkbenchStore.setState({ setAsOfTs: originalSetAsOf });
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('shows pending additions inside and outside the range and jumps within it [F3]', () => {
  const snapshot = timelineSnapshot();
  snapshot.relations.push(makeRelation({ id: 'later', from_entity: 'a', to_entity: 'b', display_valid_at_ts: start + 20 * day }));
  useWorkbenchStore.setState({ snapshot });
  useWorkbenchStore.setState({ asOfTs: start, timelineRange: { minTs: start, maxTs: start + 12 * day },
    newerRelationIds: new Set(['new', 'later']) });
  render(<TimelineConsole expanded />);
  const hint = screen.getByTestId('timeline-newer-relations');
  expect(hint).toHaveTextContent('1 条新关系在当前时刻之后');
  expect(hint).toHaveTextContent('范围外有 1 条新关系，恢复全案后可跳至末尾查看');
  fireEvent.click(within(hint).getByRole('button', { name: '跳至末尾' }));
  expect(useWorkbenchStore.getState()).toMatchObject({
    asOfTs: start + 12 * day, timelineRange: { minTs: start, maxTs: start + 12 * day },
  });
  expect(hint).not.toHaveTextContent('当前时刻之后');
  fireEvent.click(button('恢复全案'));
  expect(hint).toHaveTextContent('1 条新关系在当前时刻之后');
  fireEvent.click(within(hint).getByRole('button', { name: '跳至末尾' }));
  expect(useWorkbenchStore.getState().asOfTs).toBe(start + 40 * day);
  expect(hint).not.toBeInTheDocument();
});

it('flushes the last playback time on pagehide and leaves the working cursor untouched in preview [F3][10]', () => {
  const snapshot = timelineSnapshot();
  const storage = stubCursorStorage();
  try {
    useWorkbenchStore.getState().resetSession(null);
    useWorkbenchStore.setState({ snapshot, activeCaseId: snapshot.case.id, asOfTs: start });
    render(<TimelineConsole expanded={false} />);
    act(() => {
      useWorkbenchStore.getState().setIsPlaying(true);
      useWorkbenchStore.getState().setAsOfTs(start + day);
    });
    expect(storage.getItem(UI_STORAGE_KEY)).toBeNull();
    fireEvent(window, new Event('pagehide'));
    const persisted = storage.getItem(UI_STORAGE_KEY);
    expect(JSON.parse(persisted!)).toEqual({ timelineTsByCase: { [snapshot.case.id]: start + day } });
    act(() => {
      useWorkbenchStore.getState().setPreview(true);
      useWorkbenchStore.getState().jumpToAsOfTs(start + 2 * day);
    });
    fireEvent(window, new Event('pagehide'));
    expect(storage.getItem(UI_STORAGE_KEY)).toBe(persisted);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('allows a jump to the end with the cursor at the clamped lower bound [F3]', () => {
  useWorkbenchStore.setState({ snapshot: timelineSnapshot(), asOfTs: start });
  render(<TimelineConsole expanded />);
  expect(button('跳至开头')).toBeDisabled();
  expect(button('跳至末尾')).toBeEnabled();
  fireEvent.click(button('跳至末尾'));
  expect(useWorkbenchStore.getState().asOfTs).toBe(start + 40 * day);
});

it('maps scrubbing, keyboard steps and the playhead to event-time progress [F3]', async () => {
  const end = start + 40 * day;
  const events = [start, start + 10 * day, start + 11 * day, end];
  const scale = buildTimelineScale('event', events, start, end);
  useWorkbenchStore.setState({ snapshot: timelineSnapshot(), asOfTs: start });
  const { container } = render(<TimelineConsole expanded />);
  const slider = screen.getByTestId<HTMLInputElement>('timeline-slider');
  expect(slider).toMatchObject({ min: String(start), max: String(end), step: '1' });

  fireEvent.change(slider, { target: { value: String(start + 20 * day) } });
  await waitFor(() => expect(useWorkbenchStore.getState().asOfTs).toBe(Math.round(scale.timeAt(0.5))));
  const needle = container.querySelector<HTMLElement>('.vt-timeline-needle');
  expect(Number.parseFloat(needle?.style.left ?? '')).toBeCloseTo(50, 6);
  expect(slider.valueAsNumber).toBeCloseTo(start + 20 * day, -1);

  fireEvent.keyDown(slider, { key: 'ArrowRight' });
  expect(useWorkbenchStore.getState().asOfTs).toBe(start + 11 * day);
  expect(Number.parseFloat(needle?.style.left ?? '')).toBeCloseTo(scale.progressAt(start + 11 * day) * 100, 6);
  fireEvent.keyDown(slider, { key: 'PageDown' });
  expect(useWorkbenchStore.getState().asOfTs).toBe(start);
  fireEvent.keyDown(slider, { key: 'Home' });
  expect(useWorkbenchStore.getState().asOfTs).toBe(start);
  fireEvent.keyDown(slider, { key: 'End' });
  expect(useWorkbenchStore.getState().asOfTs).toBe(end);
});

it('places month ticks at calendar boundaries on both time scales [F3][09]', () => {
  const snapshot = timelineSnapshot();
  const early = Date.UTC(2000, 0, 1);
  snapshot.entities[0] = { ...snapshot.entities[0], first_seen_ts: early };
  snapshot.relations = Array.from({ length: 50 }, (_, i) => makeRelation({
    id: String(i), from_entity: 'a', to_entity: 'b', display_valid_at_ts: start + i * day / 2,
  }));
  useWorkbenchStore.setState({ snapshot, asOfTs: start });
  render(<TimelineConsole expanded />);
  const ticks = () => screen.getAllByTestId(/^timeline-tick-\d+$/);
  expect(ticks()[0]).toHaveTextContent(/^2000-01$/);
  expect(ticks().map(tick => tick.textContent)).toEqual(['2000-01', '2020-01', '2025-02']);
  for (const tick of ticks().slice(1, -1)) {
    expect(Number(tick.dataset.ts)).toBe(Date.parse(`${tick.textContent}-01T00:00:00Z`));
  }
  expect(screen.getByTitle('此处压缩了时间跨度')).toHaveTextContent('⫽');
  fireEvent.click(button('事件时间'));
  expect(screen.getByTestId('timeline-tick-2')).toHaveTextContent(/^2012-08$/);
  expect(screen.queryByTitle('此处压缩了时间跨度')).not.toBeInTheDocument();
});

function datedSource(reference_time_ts: number, reference_time_origin: Source['reference_time_origin']): Source {
  return {
    id: 'source-1', title: '访谈', source_type: 'document', kind: 'document', reference_time_ts,
    reliability_tier: 1, reference_time_origin, synthetic: false, status: 'committed',
    stage: null, current_chunk: 1, chunk_count: 1,
  };
}

it('skips reference-only and failed source times when stepping [F3]', () => {
  const snapshot = timelineSnapshot();
  snapshot.sources = [
    datedSource(start + 5 * day, 'manual'),
    { ...datedSource(start + 60 * day, 'manual'), id: 'latest-source' },
    { ...datedSource(start + 70 * day, 'manual'), id: 'failed-source', status: 'failed' },
  ];
  useWorkbenchStore.setState({ snapshot, asOfTs: start });
  render(<TimelineConsole expanded />);
  const slider = screen.getByTestId('timeline-slider');
  expect(slider).toHaveAttribute('max', String(start + 60 * day));
  fireEvent.keyDown(slider, { key: 'ArrowRight' });
  expect(useWorkbenchStore.getState().asOfTs).toBe(start + 10 * day);
  fireEvent.click(button('上一步'));
  expect(useWorkbenchStore.getState().asOfTs).toBe(start);
  act(() => useWorkbenchStore.getState().setAsOfTs(start + 40 * day));
  expect(button('下一步')).toBeDisabled();
  fireEvent.keyDown(slider, { key: 'ArrowRight' });
  expect(useWorkbenchStore.getState().asOfTs).toBe(start + 40 * day);
  fireEvent.click(button('跳至末尾'));
  expect(useWorkbenchStore.getState().asOfTs).toBe(start + 60 * day);
});

it('distinguishes fallback starts and labels the structured signal in its current bucket [05][08][F3]', () => {
  const snapshot = timelineSnapshot();
  const importedAt = start + 10 * day;
  snapshot.sources = [datedSource(importedAt, 'fallback')];
  const relation = snapshot.relations[1] = {
    ...snapshot.relations[1], valid_at_ts: null, valid_at_inferred: true,
    has_open_timeline_proposal: true,
    evidences: [makeEvidence({ reference_time_ts: importedAt })],
  };
  snapshot.timeline!.milestones = [{
    kind: 'conflict', ts: importedAt, count: 1, relation_count: 0, source_ids: ['source-1'], relation_ids: [relation.id],
  }];
  useWorkbenchStore.setState({ snapshot, asOfTs: importedAt, selectedRelationIds: [relation.id] });
  render(<TimelineConsole expanded />);
  const bucket = screen.getByTestId('histogram-bucket-12');
  expect(within(bucket).getByTestId('histogram-fallback-12')).toHaveClass('vt-timeline-density-fallback');
  expect(bucket).toHaveAccessibleDescription('0 条关系 · 1 冲突');
  fireEvent.focus(bucket);
  expect(screen.getByRole('tooltip')).toHaveTextContent('2025-01-11');
  expect(screen.getByRole('tooltip')).toHaveTextContent('起点为导入时间');
  expect(screen.getByRole('tooltip').querySelector('.vt-timeline-timeline_proposal')).toBeInTheDocument();
  expect(screen.getByTestId('timeline-lifespan')).toHaveAttribute('title', expect.stringContaining('≈ 2025-01-11（起点为导入时间）'));
});

it('skips hidden relation and entity timestamps when stepping in both canvas display modes [F3]', () => {
  const snapshot = timelineSnapshot();
  snapshot.entities.push(makeEntity({ id: 'hidden', hidden: true, first_seen_ts: start + day }));
  snapshot.relations.push(makeRelation({ id: 'hidden-relation', from_entity: 'a', to_entity: 'hidden',
    display_valid_at_ts: start + 2 * day }));
  useWorkbenchStore.setState({ snapshot, asOfTs: start });
  render(<TimelineConsole expanded />);

  fireEvent.click(button('下一步'));
  expect(useWorkbenchStore.getState().asOfTs).toBe(start + 10 * day);
  act(() => useWorkbenchStore.getState().setFilters({ hiddenObjects: 'omit' }));
  fireEvent.click(button('上一步'));
  expect(useWorkbenchStore.getState().asOfTs).toBe(start);
});

it('shows counts and the signal legend without reserving a lifespan row [F3][09]', () => {
  useWorkbenchStore.setState({ snapshot: timelineSnapshot(), asOfTs: start + 40 * day });
  const { container } = render(<TimelineConsole expanded />);
  const footer = container.querySelector<HTMLElement>('.vt-timeline-footer')!;
  expect(within(footer).getByTestId('timeline-counts')).toHaveTextContent('实体 2/2 · 关系 2/2');
  expect(within(footer).getByText('T1')).toBeInTheDocument();
  expect(within(footer).getByText('冲突')).toBeInTheDocument();
  expect(within(footer).getByText('结束时间提议')).toBeInTheDocument();
  expect(within(footer).getByText('事件高峰')).toBeInTheDocument();
  expect(container.querySelector('.vt-timeline-lifespan-row')).not.toBeInTheDocument();
});

it('keeps the current moment static in preview while preserving timeline transport [F3][09]', () => {
  const snapshot = timelineSnapshot();
  const momentTs = start + 10 * day;
  useWorkbenchStore.setState({ snapshot, activeCaseId: snapshot.case.id, asOfTs: momentTs });
  const { rerender } = render(<TimelineConsole expanded />);
  expect(screen.getByTestId('timeline-moment')).toHaveRole('button');
  act(() => useWorkbenchStore.getState().setPreview(true));
  rerender(<TimelineConsole expanded inPreview />);
  const moment = screen.getByTestId('timeline-moment');
  expect(moment).toHaveTextContent('档案纳入调查');
  expect(moment).not.toHaveRole('button');
  expect(moment).not.toHaveAttribute('tabindex');
  fireEvent.click(moment);
  expect(useWorkbenchStore.getState().selectedRelationIds).toEqual([]);
  expect(useWorkbenchStore.getState().inspectorHistoryBack).toEqual([]);
  fireEvent.click(button('下一步'));
  expect(useWorkbenchStore.getState().asOfTs).toBe(start + 11 * day);
  act(() => useWorkbenchStore.getState().setPreview(false));
  rerender(<TimelineConsole expanded />);
  expect(useWorkbenchStore.getState().asOfTs).toBe(momentTs);
  const detail = screen.getByTestId('timeline-moment');
  expect(detail).toHaveRole('button');
  fireEvent.click(detail);
  expect(useWorkbenchStore.getState().selectedRelationIds).toEqual(['new']);
});

it('starts in event time over the full case and switches scales without moving the range or cursor [F3][09]', () => {
  const snapshot = timelineSnapshot();
  const end = start + 40 * day;
  useWorkbenchStore.setState({ snapshot, activeCaseId: snapshot.case.id, asOfTs: start });
  render(<TimelineConsole expanded />);
  const slider = screen.getByTestId('timeline-slider');
  const trigger = button('起止范围');
  const console = screen.getByTestId('timeline-console');
  const toggle = screen.getByTestId('timeline-scale-toggle');
  expect(slider).toMatchObject({ min: String(start), max: String(end) });
  expect(console).toHaveAttribute('data-scale-mode', 'event');
  expect(trigger).not.toHaveAttribute('data-active');
  expect(trigger.previousElementSibling).toBe(toggle);
  expect(toggle).toHaveAccessibleName('事件时间');
  expect(toggle).toHaveAttribute('aria-pressed', 'true');
  expect(toggle).toHaveAttribute('data-active', 'true');
  expect(toggle).toHaveAttribute('title', expect.stringContaining('点击切换正常时间'));
  expect(screen.queryByRole('button', { name: '当前时刻在视口外 · 定位' })).not.toBeInTheDocument();
  expect(screen.getByTestId('histogram-bucket-0')).toHaveAccessibleName(/关系 1$/);
  expect(screen.getByTestId('histogram-bucket-12')).toHaveAccessibleName(/关系 1$/);
  expect(screen.getByTestId('histogram-bucket-10')).toHaveAccessibleName(/关系 0$/);

  fireEvent.click(toggle);
  expect(slider).toMatchObject({ min: String(start), max: String(end) });
  expect(useWorkbenchStore.getState().asOfTs).toBe(start);
  expect(console).toHaveAttribute('data-scale-mode', 'linear');
  expect(trigger).not.toHaveAttribute('data-active');
  expect(toggle).toHaveAccessibleName('正常时间');
  expect(toggle).toHaveAttribute('aria-pressed', 'false');
  expect(toggle).not.toHaveAttribute('data-active');
  expect(toggle).toHaveAttribute('title', expect.stringContaining('点击切换事件时间'));
  expect(screen.getByTestId('histogram-bucket-12')).toHaveAccessibleName(/关系 0$/);
  expect(screen.getByTestId('histogram-bucket-10')).toHaveAccessibleName(/关系 1$/);

  fireEvent.click(trigger);
  applyRangeDates('2025-01-09', '2025-01-14');
  const custom = { min: String(start + 8 * day), max: String(start + 13 * day) };
  expect(slider).toMatchObject(custom);
  expect(console).toHaveAttribute('data-scale-mode', 'linear');
  fireEvent.click(button('下一步'));
  expect(screen.getByTestId('histogram-bucket-16')).toHaveAccessibleName(/关系 1$/);
  fireEvent.click(toggle);
  expect(console).toHaveAttribute('data-scale-mode', 'event');
  expect(slider).toMatchObject(custom);
  expect(useWorkbenchStore.getState().asOfTs).toBe(start + 10 * day);
  expect(trigger).toHaveAttribute('data-active', 'true');
  expect(screen.getByTestId('histogram-bucket-14')).toHaveAccessibleName(/关系 1$/);
});

it('keeps the four transport jumps within a custom range and preserves the history filter [F3][09]', () => {
  const rangeStart = start + 8 * day;
  const rangeEnd = start + 13 * day;
  useWorkbenchStore.setState({
    snapshot: timelineSnapshot(), asOfTs: start + 10 * day,
    filters: { ...DEFAULT_FILTERS, showHistory: false },
  });
  render(<TimelineConsole expanded />);
  fireEvent.click(button('起止范围'));
  applyRangeDates('2025-01-09', '2025-01-14');
  const slider = screen.getByTestId('timeline-slider');
  const jumpStart = button('跳至开头');
  const jumpEnd = button('跳至末尾');
  const back = button('上一步');
  const forward = button('下一步');

  const expectJump = (control: HTMLElement, asOfTs: number) => {
    expect(control).toBeEnabled();
    fireEvent.click(control);
    expect(useWorkbenchStore.getState()).toMatchObject({ asOfTs, filters: { showHistory: false } });
    expect(slider).toMatchObject({ min: String(rangeStart), max: String(rangeEnd) });
  };
  expectJump(back, rangeStart);
  expect(jumpStart).toBeDisabled();
  expect(back).toBeDisabled();
  expectJump(forward, start + 10 * day);
  expectJump(forward, start + 11 * day);
  expectJump(forward, rangeEnd);
  expect(jumpEnd).toBeDisabled();
  expect(forward).toBeDisabled();
  expectJump(back, start + 11 * day);
  expectJump(jumpEnd, rangeEnd);
  expectJump(jumpStart, rangeStart);
});

it.each([
  { startsOnly: false, visible: 2 }, { startsOnly: true, visible: 1 },
])('keeps five transport buttons and reports $visible visible relations with startsOnly=$startsOnly [F3][09]', ({ startsOnly, visible }) => {
  const caseEnd = start + 40 * day;
  const cursor = start + 10 * day;
  useWorkbenchStore.setState({ snapshot: timelineSnapshot(), asOfTs: cursor });
  const { container } = render(<TimelineConsole expanded />);
  const slider = screen.getByTestId<HTMLInputElement>('timeline-slider');
  const trigger = screen.getByTestId('timeline-range-trigger');
  const controls = container.querySelector<HTMLElement>('.vt-timeline-controls')!;
  const transport = controls.querySelector<HTMLElement>('.vt-timeline-transport')!;
  expect(within(transport).getAllByRole('button')).toHaveLength(5);
  expect(within(controls).queryByRole('button', { name: /缩小时间轴|放大时间轴/ })).not.toBeInTheDocument();
  expect(screen.queryByTestId('timeline-range-reset')).not.toBeInTheDocument();
  expect(screen.getByTestId('timeline-counts')).toHaveTextContent('实体 1/2 · 关系 2/2');

  fireEvent.click(button('事件时间'));
  fireEvent.click(trigger);
  expect(button('开始时间')).toHaveAccessibleDescription('2025-01-01 00:00');
  expect(button('结束时间')).toHaveAccessibleDescription('2025-02-10 00:00');
  const startsToggle = () => screen.getByRole('checkbox', { name: '只看范围内新增' });
  expect(startsToggle()).not.toBeChecked();
  if (startsOnly) fireEvent.click(startsToggle());
  applyRangeDates('2025-01-09', '2025-01-14');

  const range = { minTs: start + 8 * day, maxTs: start + 13 * day };
  const appliedRange = { ...range, ...(startsOnly && { startsOnly }) };
  expect(useWorkbenchStore.getState().timelineRange).toEqual(appliedRange);
  expect(slider).toMatchObject({ min: String(range.minTs), max: String(range.maxTs) });
  expect(screen.getByTestId('timeline-counts')).toHaveTextContent(`实体 1/2 · 关系 ${visible}/2`);
  expect(screen.getAllByTestId(/^histogram-bucket-\d+$/).filter(bucket =>
    bucket.getAttribute('aria-label')?.endsWith('关系 1'))).toHaveLength(1);
  fireEvent.click(trigger);
  expect(startsToggle()).toHaveProperty('checked', startsOnly);
  fireEvent.click(startsToggle());
  expect(useWorkbenchStore.getState().timelineRange).toEqual(appliedRange);
  fireEvent.keyDown(screen.getByRole('dialog', { name: '起止范围' }), { key: 'Escape' });
  fireEvent.click(trigger);
  expect(startsToggle()).toHaveProperty('checked', startsOnly);
  fireEvent.keyDown(screen.getByRole('dialog', { name: '起止范围' }), { key: 'Escape' });
  expect(trigger).toHaveAttribute('data-active', 'true');
  const reset = screen.getByTestId('timeline-range-reset');
  expect(reset.previousElementSibling).toBe(trigger);
  fireEvent.click(reset);
  expect(useWorkbenchStore.getState()).toMatchObject({ timelineRange: null, asOfTs: cursor });
  expect(slider).toMatchObject({ min: String(start), max: String(caseEnd) });
  expect(screen.getByTestId('timeline-counts')).toHaveTextContent('关系 2/2');
  expect(trigger).not.toHaveAttribute('data-active');
  expect(button('正常时间')).toHaveAttribute('aria-pressed', 'false');
  expect(screen.queryByTestId('timeline-range-reset')).not.toBeInTheDocument();
  fireEvent.click(trigger);
  expect(startsToggle()).not.toBeChecked();
});

it('preserves the chosen scale and history filter when applying and resetting a range [F3][09]', () => {
  const snapshot = timelineSnapshot();
  const range = { minTs: start + 9 * day, maxTs: start + 12 * day };
  const filters = { ...DEFAULT_FILTERS, showHistory: false };
  useWorkbenchStore.setState({ snapshot, filters, asOfTs: start + 40 * day });
  render(<TimelineConsole expanded />);
  const trigger = screen.getByTestId('timeline-range-trigger');
  fireEvent.click(button('事件时间'));
  fireEvent.click(trigger);
  applyRangeDates('2025-01-10', '2025-01-13');
  expect(trigger).toHaveAttribute('data-active', 'true');
  expect(useWorkbenchStore.getState()).toMatchObject({ timelineRange: range, asOfTs: range.maxTs, filters });

  fireEvent.click(screen.getByTestId('timeline-range-reset'));
  expect(trigger).not.toHaveAttribute('data-active');
  expect(useWorkbenchStore.getState()).toMatchObject({ timelineRange: null, asOfTs: range.maxTs, filters });
  expect(button('正常时间')).toBeInTheDocument();
});

it('locates an offscreen cursor without moving it and resets range and scale on case switch [F3]', () => {
  const snapshot = timelineSnapshot();
  const end = start + 40 * day;
  useWorkbenchStore.setState({ snapshot, activeCaseId: snapshot.case.id, asOfTs: start + 10 * day });
  render(<TimelineConsole expanded />);
  const slider = screen.getByTestId<HTMLInputElement>('timeline-slider');
  const locate = '当前时刻在视口外 · 定位';
  const toggle = screen.getByTestId('timeline-scale-toggle');
  expect(slider).toMatchObject({ min: String(start), max: String(end) });
  expect(screen.queryByRole('button', { name: locate })).not.toBeInTheDocument();

  fireEvent.click(toggle);
  fireEvent.click(button('起止范围'));
  fireEvent.click(screen.getByRole('checkbox', { name: '只看范围内新增' }));
  applyRangeDates('2025-01-09', '2025-01-14');
  act(() => useWorkbenchStore.getState().setAsOfTs(end));
  expect(slider).toMatchObject({ min: String(start + 8 * day), max: String(start + 13 * day) });
  fireEvent.click(button(locate));
  expect(useWorkbenchStore.getState().asOfTs).toBe(end);
  expect(slider).toMatchObject({ min: String(end - 5 * day), max: String(end) });
  expect(useWorkbenchStore.getState().timelineRange?.startsOnly).toBe(true);
  expect(screen.queryByRole('button', { name: locate })).not.toBeInTheDocument();

  fireEvent.click(screen.getByTestId('timeline-date-bubble'));
  const picker = screen.getByRole('dialog', { name: '当前时刻' });
  fireEvent.change(within(picker).getByRole('combobox'), { target: { value: '1' } });
  fireEvent.click(within(picker).getByRole('button', { name: '2025-01-03' }));
  fireEvent.click(within(picker).getByRole('button', { name: '确定' }));
  expect(useWorkbenchStore.getState().asOfTs).toBe(start + 2 * day);
  expect(Number(slider.min)).toBeLessThan(start + 2 * day);
  expect(useWorkbenchStore.getState().timelineRange?.startsOnly).toBe(true);
  expect(screen.queryByRole('button', { name: locate })).not.toBeInTheDocument();

  const nextCase = {
    ...snapshot,
    case: makeCaseInfo('another-case'),
  };
  act(() => useWorkbenchStore.setState({ snapshot: nextCase }));
  expect(slider).toMatchObject({ min: String(start), max: String(end) });
  expect(useWorkbenchStore.getState().timelineRange).toBeNull();
  expect(toggle).toHaveAccessibleName('事件时间');
  expect(toggle).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByTestId('timeline-console')).toHaveAttribute('data-scale-mode', 'event');
  expect(screen.queryByRole('button', { name: locate })).not.toBeInTheDocument();
});

function chooseRangeDate(label: string, date: string) {
  fireEvent.click(button(label));
  const calendar = within(screen.getByTestId('timeline-range-popover')).getByRole('dialog', { name: label });
  fireEvent.change(within(calendar).getByRole('combobox'), { target: { value: String(Number(date.slice(5, 7))) } });
  const day = within(calendar).getByRole('button', { name: date });
  fireEvent.pointerDown(day);
  fireEvent.click(day);
  fireEvent.click(within(calendar).getByRole('button', { name: '确定' }));
}

function applyRangeDates(startDate: string, endDate: string) {
  chooseRangeDate('开始时间', startDate);
  chooseRangeDate('结束时间', endDate);
  fireEvent.click(button('应用范围'));
}

it('updates the draft when the year, month or month arrows change [F3][09]', () => {
  const snapshot = timelineSnapshot();
  snapshot.entities[1].first_seen_ts = Date.UTC(2028, 1, 29, 14, 30);
  useWorkbenchStore.setState({ snapshot, asOfTs: start });
  render(<TimelineConsole expanded />);
  fireEvent.click(button('起止范围'));

  fireEvent.click(button('结束时间'));
  let calendar = within(screen.getByRole('dialog', { name: '结束时间' }));
  const year = calendar.getByRole('textbox', { name: '年份' });
  fireEvent.change(year, { target: { value: '2' } });
  expect(year).toHaveValue('2');
  fireEvent.change(year, { target: { value: '2026' } });
  expect(calendar.getByRole('button', { name: '2026-02-28' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.keyDown(year, { key: 'Enter' });
  expect(button('结束时间')).toHaveAccessibleDescription('2026-02-28 14:30');

  fireEvent.click(button('结束时间'));
  calendar = within(screen.getByRole('dialog', { name: '结束时间' }));
  fireEvent.change(calendar.getByRole('combobox', { name: '月份' }), { target: { value: '12' } });
  fireEvent.click(calendar.getByRole('button', { name: '下个月' }));
  expect(calendar.getByRole('textbox', { name: '年份' })).toHaveValue('2027');
  fireEvent.click(calendar.getByRole('button', { name: '确定' }));
  expect(button('结束时间')).toHaveAccessibleDescription('2027-01-28 14:30');
  fireEvent.click(button('应用范围'));
  expect(useWorkbenchStore.getState().timelineRange?.maxTs).toBe(Date.UTC(2027, 0, 28, 14, 30));
});

it('keeps February 29 when intermediate year digits pass through a non-leap year [F3][09]', () => {
  const snapshot = timelineSnapshot();
  snapshot.entities[1].first_seen_ts = Date.UTC(2028, 1, 29, 14, 30);
  useWorkbenchStore.setState({ snapshot });
  render(<TimelineConsole expanded />);
  fireEvent.click(button('起止范围'));
  const end = button('结束时间');
  fireEvent.click(end);
  const calendar = within(screen.getByRole('dialog', { name: '结束时间' }));
  const year = calendar.getByRole('textbox', { name: '年份' });
  act(() => year.focus());
  for (const value of ['2', '20', '202', '2024']) fireEvent.change(year, { target: { value } });
  expect(calendar.getByRole('button', { name: '2024-02-29' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.keyDown(year, { key: 'Enter' });
  expect(end).toHaveFocus();
  expect(end).toHaveAccessibleDescription('2024-02-29 14:30');
});

it('keeps the current time at the endpoint when applying a custom range ending there [F3]', () => {
  const snapshot = timelineSnapshot();
  const end = start + 40 * day;
  useWorkbenchStore.setState({ snapshot, asOfTs: end });
  render(<TimelineConsole expanded />);
  fireEvent.click(button('起止范围'));
  chooseRangeDate('开始时间', '2025-01-09');
  fireEvent.click(button('应用范围'));
  expect(useWorkbenchStore.getState()).toMatchObject({
    asOfTs: end, timelineRange: { minTs: start + 8 * day, maxTs: end },
  });
});

it('commits calendar drafts when switching fields or applying and cancels on Escape [F3][09]', () => {
  useWorkbenchStore.setState({ snapshot: timelineSnapshot(), asOfTs: start });
  render(<TimelineConsole expanded />);
  fireEvent.click(button('起止范围'));
  const startField = button('开始时间');
  const endField = button('结束时间');
  fireEvent.click(startField);
  fireEvent.click(button('2025-01-09'));
  fireEvent.pointerDown(endField);
  fireEvent.click(endField);
  expect(startField).toHaveAccessibleDescription('2025-01-09 00:00');

  const endCalendar = within(screen.getByRole('dialog', { name: '结束时间' }));
  fireEvent.click(endCalendar.getByRole('button', { name: '2025-02-04' }));
  fireEvent.keyDown(endCalendar.getByRole('button', { name: '2025-02-04' }), { key: 'Escape' });
  expect(endField).toHaveAccessibleDescription('2025-02-10 00:00');

  fireEvent.click(endField);
  fireEvent.click(button('2025-02-07'));
  act(() => startField.focus());
  expect(startField).toHaveFocus();
  expect(endField).toHaveAccessibleDescription('2025-02-07 00:00');

  fireEvent.click(endField);
  fireEvent.click(button('2025-02-01'));
  const apply = button('应用范围');
  fireEvent.pointerDown(apply);
  fireEvent.click(apply);
  expect(useWorkbenchStore.getState().timelineRange).toEqual({ minTs: start + 8 * day, maxTs: start + 31 * day });
});

it('sets end-time presets from the start and jumps the end calendar to the selected start day [F3][09]', () => {
  const snapshot = timelineSnapshot();
  snapshot.entities[1].first_seen_ts = Date.UTC(2026, 0, 15);
  const current = Date.UTC(2025, 1, 5, 0, 0, 30);
  useWorkbenchStore.setState({ snapshot, asOfTs: current });
  render(<TimelineConsole expanded />);
  fireEvent.click(button('起止范围'));
  chooseRangeDate('开始时间', '2025-01-31');
  fireEvent.click(button('结束时间'));
  const calendar = within(screen.getByRole('dialog', { name: '结束时间' }));
  fireEvent.click(calendar.getByRole('button', { name: '跳至开始月' }));
  expect(calendar.getByRole('textbox', { name: '年份' })).toHaveValue('2025');
  expect(calendar.getByRole('combobox', { name: '月份' })).toHaveValue('1');
  expect(calendar.getByRole('button', { name: '2025-01-31' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.keyDown(calendar.getByRole('button', { name: '跳至开始月' }), { key: 'Escape' });

  const presets = within(screen.getByTestId('timeline-range-presets'));
  for (const [label, date] of [
    ['+1天', '2025-02-01'], ['+1周', '2025-02-07'], ['+1月', '2025-02-28'],
    ['+3月', '2025-04-30'], ['+1年', '2026-01-15'], ['截至当前', '2025-02-05'],
  ]) {
    fireEvent.click(presets.getByRole('button', { name: label }));
    expect(button('结束时间')).toHaveAccessibleDescription(date + ' 00:00');
  }
  act(() => useWorkbenchStore.getState().setAsOfTs(Date.UTC(2025, 0, 31)));
  expect(presets.getByRole('button', { name: '截至当前' })).toBeDisabled();
  fireEvent.click(button('应用范围'));
  expect(useWorkbenchStore.getState().timelineRange?.maxTs).toBe(current);
});

it('reports a wholly out-of-case range separately and clamps a partial overlap [F3][09]', () => {
  useWorkbenchStore.setState({ snapshot: timelineSnapshot(), asOfTs: start });
  render(<TimelineConsole expanded />);
  fireEvent.click(button('起止范围'));
  chooseRangeDate('结束时间', '2025-03-15');
  chooseRangeDate('开始时间', '2025-03-01');
  expect(screen.getByRole('alert')).toHaveTextContent('所选范围超出案件时间跨度');
  expect(button('应用范围')).toBeDisabled();
  expect(button('+1天')).toBeDisabled();

  chooseRangeDate('开始时间', '2025-02-01');
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  fireEvent.click(button('应用范围'));
  expect(useWorkbenchStore.getState().timelineRange).toEqual({ minTs: start + 31 * day, maxTs: start + 40 * day });
});

it('disables the current-time preset if clamping cannot put the end after the start [F3]', () => {
  useWorkbenchStore.setState({ snapshot: timelineSnapshot(), asOfTs: start + 45 * day });
  render(<TimelineConsole expanded />);
  fireEvent.click(button('起止范围'));
  chooseRangeDate('开始时间', '2025-02-10');
  expect(button('截至当前')).toBeDisabled();
});

it.each(['事件时间', '正常时间'])('clamps the cursor and plays the chosen range on the %s scale [F3][09]', (mode) => {
  const snapshot = timelineSnapshot();
  const caseEnd = start + 40 * day;
  const rangeStart = start + 8 * day;
  const rangeEnd = start + 13 * day;
  useWorkbenchStore.setState({ snapshot, activeCaseId: snapshot.case.id, asOfTs: caseEnd });
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
  const frames: (number | null)[] = [];
  const unsubscribe = useWorkbenchStore.subscribe((state, previous) => {
    if (state.asOfTs !== previous.asOfTs) frames.push(state.asOfTs);
  });
  try {
    render(<TimelineConsole expanded />);
    if (mode === '正常时间') fireEvent.click(button('事件时间'));
    const slider = screen.getByTestId<HTMLInputElement>('timeline-slider');
    const trigger = button('起止范围');
    fireEvent.click(trigger);
    expect(screen.getByRole('dialog', { name: '起止范围' }).parentElement).toBe(document.body);
    applyRangeDates('2025-01-09', '2025-01-14');
    expect(slider).toHaveAttribute('min', String(rangeStart));
    expect(slider).toHaveAttribute('max', String(rangeEnd));
    expect(useWorkbenchStore.getState().asOfTs).toBe(rangeEnd);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveAttribute('data-active', 'true');

    frames.length = 0;
    fireEvent.click(button('播放'));
    expect(useWorkbenchStore.getState()).toMatchObject({ asOfTs: rangeStart, isPlaying: true });
    act(() => vi.advanceTimersByTime(1600));
    const elapsedTs = mode === '事件时间' ? (2 * day * 0.2) / (0.7 / 3 + 0.3 * 2 / 5) : day;
    expect(useWorkbenchStore.getState().asOfTs).toBe(rangeStart + Math.round(elapsedTs));
    act(() => vi.advanceTimersByTime(6400));
    expect(useWorkbenchStore.getState()).toMatchObject({ asOfTs: rangeEnd, isPlaying: false });
    expect(frames.every(ts => ts !== null && ts >= rangeStart && ts <= rangeEnd)).toBe(true);

    fireEvent.click(trigger);
    expect(button('开始时间')).toHaveAccessibleDescription('2025-01-09 00:00');
    expect(button('结束时间')).toHaveAccessibleDescription('2025-01-14 00:00');
    fireEvent.click(within(screen.getByTestId('timeline-range-popover')).getByRole('button', { name: '恢复全案' }));
    expect(slider).toHaveAttribute('min', String(start));
    expect(slider).toHaveAttribute('max', String(caseEnd));
    expect(trigger).not.toHaveAttribute('data-active');
    fireEvent.click(trigger);
    expect(button('恢复全案')).toBeDisabled();
  } finally {
    unsubscribe();
    cleanup();
    vi.useRealTimers();
  }
});

it('rejects equal range dates and dismisses the calendar before the range dialog [F3][09]', () => {
  const snapshot = timelineSnapshot();
  useWorkbenchStore.setState({ snapshot, asOfTs: start });
  const { rerender } = render(<TimelineConsole expanded />);
  const trigger = button('起止范围');
  fireEvent.click(trigger);
  chooseRangeDate('开始时间', '2025-02-10');
  expect(button('应用范围')).toBeDisabled();
  expect(screen.getByRole('alert')).toHaveTextContent('开始时间必须早于结束时间');

  fireEvent.click(button('结束时间'));
  fireEvent.keyDown(screen.getByRole('dialog', { name: '结束时间' }), { key: 'Escape' });
  expect(screen.queryByRole('dialog', { name: '结束时间' })).not.toBeInTheDocument();
  expect(button('结束时间')).toHaveFocus();
  fireEvent.keyDown(button('结束时间'), { key: 'Escape' });
  expect(trigger).toHaveFocus();
  expect(trigger).toHaveAttribute('aria-expanded', 'false');

  fireEvent.click(trigger);
  expect(button('应用范围')).toBeEnabled();
  fireEvent.pointerDown(document.body);
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(trigger);
  act(() => useWorkbenchStore.setState({ snapshot: { ...snapshot, case: makeCaseInfo('other-case') } }));
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(trigger);
  rerender(<TimelineConsole expanded={false} />);
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
});

it('jumps to an actual relation start and disables empty buckets [F3][05]', () => {
  const snapshot = timelineSnapshot();
  useWorkbenchStore.setState({ snapshot, asOfTs: start + 12 * day, filters: { ...DEFAULT_FILTERS, showHistory: false } });
  render(<TimelineConsole expanded />);

  fireEvent.click(screen.getByTestId('histogram-bucket-12'));
  expect(useWorkbenchStore.getState().asOfTs).toBe(start + 10 * day);
  expect(screen.getByTestId('timeline-counts')).toHaveTextContent('关系 2/2');

  const emptyBucket = screen.getByTestId('histogram-bucket-22');
  expect(emptyBucket).toBeDisabled();
  fireEvent.click(emptyBucket);
  expect(useWorkbenchStore.getState().asOfTs).toBe(start + 10 * day);
});

it('discards the range and hover when the same case span shrinks [F3][09]', () => {
  const snapshot = timelineSnapshot();
  useWorkbenchStore.setState({ snapshot, asOfTs: start + 10 * day });
  render(<TimelineConsole expanded />);
  const slider = screen.getByTestId<HTMLInputElement>('timeline-slider');
  fireEvent.click(button('起止范围'));
  applyRangeDates('2025-01-10', '2025-01-13');
  expect(Number(slider.min)).toBe(start + 9 * day);
  expect(button('事件时间')).toHaveAttribute('aria-pressed', 'true');
  expect(button('起止范围')).toHaveAttribute('data-active', 'true');
  fireEvent.pointerEnter(screen.getByTestId('histogram-bucket-10'));
  expect(screen.getByRole('tooltip')).toBeInTheDocument();

  const end = start + 11 * day;
  act(() => useWorkbenchStore.setState({ snapshot: {
    ...snapshot, entities: [snapshot.entities[0], { ...snapshot.entities[1], first_seen_ts: end }],
  } }));
  expect(Number(slider.min)).toBe(start);
  expect(Number(slider.max)).toBe(end);
  expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

  act(() => useWorkbenchStore.setState({ snapshot }));
  expect(Number(slider.min)).toBe(start);
  expect(Number(slider.max)).toBe(start + 40 * day);
  expect(button('事件时间')).toHaveAttribute('aria-pressed', 'true');
  expect(button('起止范围')).not.toHaveAttribute('data-active');
});

it('dismisses the hovered bucket with Escape while the slider has focus [F3][09]', () => {
  useWorkbenchStore.setState({ snapshot: timelineSnapshot() });
  render(<TimelineConsole expanded />);
  const slider = screen.getByTestId('timeline-slider');
  slider.focus();
  fireEvent.pointerEnter(screen.getByTestId('histogram-bucket-10'));
  expect(slider).toHaveFocus();
  expect(screen.getByRole('tooltip')).toBeInTheDocument();
  fireEvent.keyDown(slider, { key: 'Escape' });
  expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
});

it('keeps image reveal specific to the chosen path evidence and case [F3][F5]', () => {
  const snapshot = timelineSnapshot();
  const transition = start + day;
  snapshot.entities[1] = { ...snapshot.entities[1], first_seen_ts: start };
  snapshot.relations = [
    makeRelation({ id: 'first', from_entity: 'a', to_entity: 'b', display_valid_at_ts: start, invalid_at_ts: transition,
      evidences: [makeEvidence({ image_id: 'first-image', title: '初始照片' })] }),
    makeRelation({ id: 'second', from_entity: 'a', to_entity: 'b', display_valid_at_ts: transition,
      evidences: [makeEvidence({ image_id: 'second-image', title: '后续照片' })] }),
  ];
  const pathQuery = { fromId: 'a', toId: 'b', includeHistory: false, includeHypotheses: false };
  useWorkbenchStore.setState({ asOfTs: start });
  const { rerender } = render(<PathDetailView pathQuery={pathQuery} snapshot={snapshot} />);
  fireEvent.click(button('图片证据'));
  expect(screen.getByRole('img', { name: '初始照片' })).toBeInTheDocument();

  act(() => useWorkbenchStore.setState({ asOfTs: transition }));
  expect(button('图片证据')).toHaveAttribute('aria-pressed', 'false');
  expect(screen.queryByRole('img')).not.toBeInTheDocument();
  fireEvent.click(button('图片证据'));
  expect(screen.getByRole('img', { name: '后续照片' })).toBeInTheDocument();
  fireEvent.click(button('图片证据'));
  expect(screen.queryByRole('img')).not.toBeInTheDocument();

  act(() => useWorkbenchStore.setState({ asOfTs: start }));
  expect(screen.getByRole('img', { name: '初始照片' })).toBeInTheDocument();
  rerender(<PathDetailView pathQuery={pathQuery} snapshot={{ ...snapshot, case: makeCaseInfo('another-case') }} />);
  expect(button('图片证据')).toHaveAttribute('aria-pressed', 'false');
  expect(screen.queryByRole('img')).not.toBeInTheDocument();
});

it('updates density for revealed objects and links the moment, tooltip and selected object [F3]', () => {
  const snapshot = timelineSnapshot();
  snapshot.relations.push(makeRelation({ id: 'hidden', from_entity: 'a', to_entity: 'b',
    display_valid_at_ts: start + 10 * day, hidden: true }));
  useWorkbenchStore.setState({ snapshot, activeCaseId: snapshot.case.id, asOfTs: start + 10 * day,
    selectedEntityIds: ['a'] });
  const { container } = render(<TimelineConsole expanded />);
  const moment = screen.getByTestId('timeline-moment');
  expect(moment).toHaveTextContent('当前事件桶 · 2025-01-11');
  expect(moment).toHaveTextContent('+1 新增');
  expect(moment).toHaveTextContent('1 冲突');
  expect(moment).toHaveTextContent('档案纳入调查');
  expect(screen.getByTestId('timeline-lifespan')).toHaveTextContent('活跃观察期 · 档案');
  expect(screen.getByTestId('timeline-lifespan').querySelector('.vt-timeline-lifespan-fill'))
    .toHaveAttribute('data-open-ended', 'true');

  const bucket = screen.getByTestId('histogram-bucket-12');
  expect(bucket).toHaveAccessibleName(/关系 1$/);
  fireEvent.focus(bucket);
  const tooltip = screen.getByRole('tooltip');
  expect(tooltip.parentElement).toBe(document.body);
  expect(container).not.toContainElement(tooltip);
  expect(tooltip).toHaveTextContent('档案纳入调查');
  fireEvent.blur(bucket);
  expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

  fireEvent.click(moment);
  expect(useWorkbenchStore.getState().selectedRelationIds).toEqual(['new']);
  const relationLifespan = screen.getByTestId('timeline-lifespan');
  expect(relationLifespan.textContent).not.toContain('活跃观察期');
  expect(relationLifespan).toHaveTextContent('一般关联 · 档案纳入调查');
  const fill = relationLifespan.querySelector<HTMLElement>('.vt-timeline-lifespan-fill');
  expect(Number.parseFloat(fill?.style.left ?? '')).toBeCloseTo(30.8333, 3);
  expect(Number.parseFloat(fill?.style.width ?? '')).toBeCloseTo(24.0833, 3);
  fireEvent.click(button('下一步'));
  expect(screen.getByTestId('timeline-moment')).toHaveTextContent('1 失效');
  fireEvent.click(relationLifespan);
  expect(useWorkbenchStore.getState().asOfTs).toBe(start + 10 * day);

  act(() => useWorkbenchStore.getState().setAsOfTs(start));
  expect(screen.getByTestId('timeline-moment')).toHaveTextContent('+1 新增');
  act(() => useWorkbenchStore.getState().setFilters({ hiddenObjects: 'omit' }));
  expect(bucket).toHaveAccessibleName(/关系 1$/);
  expect(button('事件时间')).toHaveAttribute('aria-pressed', 'true');
});

it('opens the relations in the current bucket and focuses a chosen relation [F3]', () => {
  const snapshot = timelineSnapshot();
  snapshot.relations.push(makeRelation({
    id: 'also', statement: '另一条同期记录', from_entity: 'a', to_entity: 'b', display_valid_at_ts: start + 10 * day,
  }));
  useWorkbenchStore.setState({ snapshot, activeCaseId: snapshot.case.id, asOfTs: start + 10 * day });
  render(<TimelineConsole expanded />);
  const moment = screen.getByTestId('timeline-moment');
  expect(moment).toHaveTextContent('当前事件桶 · 2025-01-11');
  expect(moment).toHaveTextContent('+2 新增');
  fireEvent.click(moment);
  const list = screen.getByRole('dialog', { name: '当前事件桶的关系' });
  expect(within(list).getByText('当前事件桶 · 2025-01-11')).toBeVisible();
  expect(within(list).getAllByRole('listitem')).toHaveLength(2);
  fireEvent.click(within(list).getByRole('button', { name: '另一条同期记录' }));
  expect(list).not.toBeVisible();
  expect(useWorkbenchStore.getState().inspectionTarget).toEqual({ kind: 'relation', id: 'also' });
});

it('keeps playback running through collapse and resumes from inverse progress [F3]', () => {
  const snapshot = { ...timelineSnapshot(), timeline: undefined };
  const end = start + 4 * day;
  snapshot.entities[1] = { ...snapshot.entities[1], first_seen_ts: end };
  snapshot.relations[1] = { ...snapshot.relations[1], display_valid_at_ts: start + day, invalid_at_ts: null };
  useWorkbenchStore.setState({ snapshot, asOfTs: end });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
  try {
    function SpineControls() {
      const [expanded, setExpanded] = useState(false);
      return <TimelineConsole expanded={expanded} onToggle={() => setExpanded(value => !value)} />;
    }
    render(<SpineControls />);
    expect(screen.getByTestId('timeline-as-of')).toHaveTextContent('2025-01-05');
    expect(button('展开时间轴')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('timeline-ticks')).not.toBeInTheDocument();
    fireEvent.click(button('播放'));
    expect(button('展开时间轴')).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(800));
    fireEvent.click(button('展开时间轴'));
    act(() => vi.advanceTimersByTime(800));
    const paused = start + Math.round(day * 0.2 / 0.425);
    expect(useWorkbenchStore.getState().asOfTs).toBe(paused);
    fireEvent.click(button('暂停'));
    act(() => vi.advanceTimersByTime(1600));
    expect(useWorkbenchStore.getState().asOfTs).toBe(paused);
    fireEvent.click(button('收起时间轴'));
    fireEvent.click(button('播放'));
    act(() => vi.advanceTimersByTime(6400));
    expect(useWorkbenchStore.getState()).toMatchObject({ asOfTs: end, isPlaying: false });
  } finally {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('shows the selected lifespan and pulses only for external time changes in the mini track [F3][09]', () => {
  const snapshot = timelineSnapshot();
  useWorkbenchStore.setState({ snapshot, asOfTs: start, selectedRelationIds: ['new'] });
  const { container } = render(<TimelineConsole expanded={false} />);
  const mini = screen.getByTestId('timeline-mini-track');
  expect(mini.querySelector('.vt-timeline-mini-lifespan')).toBeInTheDocument();
  expect(mini).toHaveAttribute('data-range-active', 'false');
  act(() => useWorkbenchStore.getState().setTimelineRange({ minTs: start, maxTs: start + 12 * day }));
  expect(mini).toHaveAttribute('data-range-active', 'true');

  const animate = vi.fn(() => ({ cancel: vi.fn() }));
  const needle = container.querySelector('.vt-timeline-needle')!;
  Object.assign(needle, { animate });
  const slider = screen.getByTestId('timeline-slider');
  fireEvent.keyDown(slider, { key: 'End' });
  expect(animate).not.toHaveBeenCalled();
  act(() => useWorkbenchStore.getState().setAsOfTs(start + 10 * day));
  expect(animate).toHaveBeenCalledWith(expect.any(Array), { duration: 600, easing: 'ease-out' });
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  try {
    act(() => useWorkbenchStore.getState().setAsOfTs(start + 11 * day));
    expect(animate).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('does not reach the endpoint early or restart after switching scale in a one-millisecond span [F3]', () => {
  const snapshot = timelineSnapshot();
  snapshot.relations = [];
  snapshot.entities[1].first_seen_ts = start + 1;
  useWorkbenchStore.setState({ snapshot, asOfTs: start });
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
  try {
    render(<TimelineConsole expanded />);
    fireEvent.click(button('播放'));
    act(() => vi.advanceTimersByTime(4_800));
    expect(useWorkbenchStore.getState()).toMatchObject({ asOfTs: start, isPlaying: true });
    fireEvent.click(button('事件时间'));
    act(() => vi.advanceTimersByTime(3_200));
    expect(useWorkbenchStore.getState()).toMatchObject({ asOfTs: start + 1, isPlaying: false });
  } finally {
    vi.useRealTimers();
  }
});

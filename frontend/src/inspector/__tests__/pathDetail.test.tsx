import { start, end, makeSnapshot, setSnapshot, button, historyButton } from './harness';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { makeEntity } from '../../api/__tests__/fixtures';
import { UI_STORAGE_KEY, useWorkbenchStore } from '../../store/workbenchStore';
import { RightInspector } from '../RightInspector';

describe('RightInspector v2 [F2][F4][F5][F6]', () => {
  it('shows hop evidence strength and renamed entities without fetching evidence during path traversal', () => {
    const snap = makeSnapshot();
    snap.entities[0] = { ...snap.entities[0], display_name: '张总' };
    snap.relations[1] = {
      ...snap.relations[1], confidence: 'high', confidence_origin: 'manual', verification_state: 'verified', verification_origin: 'manual',
      best_source_tier: null, evidence_count: 0, evidences: [],
    };
    setSnapshot(snap);
    useWorkbenchStore.getState().startPath('ent-a', 'ent-c');
    render(<RightInspector />);
    expect(screen.getByText('共 2 跳')).toBeVisible();
    expect(screen.getAllByText('张总').length).toBeGreaterThan(0);
    const firstHop = screen.getByRole('button', { name: /第 1 跳.*张伟担任/ });
    expect(within(firstHop).getByText('证据强度 · 中')).toBeVisible();
    expect(within(firstHop).getByText('主张口径 · 陈述')).toBeVisible();
    const secondHop = screen.getByRole('button', { name: /第 2 跳.*星辰科技与林芳曾有合作/ });
    expect(within(secondHop).getByText('人工核实 · 无信源摘录')).toBeVisible();
    expect(within(secondHop).getByText('证据强度 · 高')).toBeVisible();
    const load = useWorkbenchStore.getState().loadEvidenceForRelation;
    expect(load).not.toHaveBeenCalled();
    fireEvent.click(firstHop);
    expect(screen.getByRole('heading', { name: '张伟担任星辰科技首席架构师' })).toBeVisible();
    expect(load).toHaveBeenCalledExactlyOnceWith('r-1');
    fireEvent.click(historyButton('后退'));
    expect(screen.getByText('共 2 跳')).toBeVisible();
    fireEvent.click(historyButton('前进'));
    expect(screen.getByRole('heading', { name: '张伟担任星辰科技首席架构师' })).toBeVisible();
  });

  it('directs analysts to entity-type filters when F5 has no unlock hint [F5]', () => {
    useWorkbenchStore.setState(state => ({
      filters: { ...state.filters, entityTypes: { ...state.filters.entityTypes, Organization: false } },
    }));
    useWorkbenchStore.getState().startPath('ent-a', 'ent-c');
    render(<RightInspector />);
    expect(screen.getByText('当前过滤条件下起终点不连通')).toBeVisible();
    expect(screen.getByText('请在实体类型筛选中启用相关类型。')).toBeVisible();
    expect(screen.queryByText('6 跳内未找到关联路径')).not.toBeInTheDocument();
  });

  it('searches path endpoints by alias and jumps to the first future connection [F5]', () => {
    const snapshot = makeSnapshot();
    snapshot.entities[2] = { ...snapshot.entities[2], aliases: ['Lin Fang'] };
    snapshot.entities.push(makeEntity({ id: 'hidden', name: '林某', aliases: ['Lin Hidden'], hidden: true }));
    snapshot.relations[1] = { ...snapshot.relations[1], display_valid_at_ts: end };
    setSnapshot(snapshot);
    useWorkbenchStore.getState().startPath('ent-a', 'ent-b');
    render(<RightInspector />);
    const endpoint = screen.getByRole('combobox', { name: '终点实体' });
    expect(endpoint).toHaveValue('星辰科技');
    const path = screen.getByRole('region', { name: '最短路径' });
    expect(path.parentElement?.firstElementChild).toBe(path);

    fireEvent.focus(endpoint);
    fireEvent.change(endpoint, { target: { value: 'LIN' } });
    const options = within(screen.getByRole('listbox', { name: '终点实体' }));
    expect(options.getAllByRole('option')).toHaveLength(2);
    expect(options.getByRole('option', { name: '林某 · 已隐藏' })).toBeVisible();
    fireEvent.change(endpoint, { target: { value: 'lin fang' } });
    expect(options.getByRole('option', { name: '林芳' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(endpoint, { key: 'Enter' });
    expect(endpoint).toHaveValue('林芳');
    expect(endpoint).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText(/该时刻尚未形成关联/)).toBeVisible();
    expect(useWorkbenchStore.getState().asOfTs).toBe(start);
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', { getItem: () => null, setItem });
    fireEvent.click(button('跳至最早连通时刻'));
    expect(useWorkbenchStore.getState().asOfTs).toBe(end);
    expect(setItem).toHaveBeenCalledExactlyOnceWith(UI_STORAGE_KEY, JSON.stringify({
      timelineTsByCase: { [snapshot.case.id]: end },
    }));
    expect(screen.getByRole('group', { name: '路径总览' })).toHaveTextContent('张伟 → 星辰科技 → 林芳');
  });

  it('[F5] marks a reverse traversal and keeps the stored relation direction', () => {
    useWorkbenchStore.getState().startPath('ent-a', 'ent-b');
    render(<RightInspector />);
    expect(screen.queryByText('反向遍历')).not.toBeInTheDocument();

    fireEvent.click(button('交换起点与终点'));

    const hop = screen.getByRole('button', { name: /第 1 跳/ });
    expect(within(hop).getByText('反向遍历')).toBeVisible();
    expect(hop).toHaveAccessibleName(/张伟 担任 星辰科技/);
  });
});

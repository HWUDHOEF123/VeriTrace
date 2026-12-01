import { makeSnapshot, resetStore, renderCaseApp } from './harness';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { toCaseSummary } from '../../api/__tests__/fixtures';
import { patchCase } from '../../api/client';
import { GraphCanvas } from '../../canvas/GraphCanvas';
import { CaseDirectory } from '../../cases/CaseDirectory';
import { useWorkbenchStore } from '../../store/workbenchStore';
import { TopBar } from '../TopBar';

describe('VeriTrace M2 Panels & Modals', () => {
  it('links to the GitHub repository from the directory footer [09]', () => {
    render(<CaseDirectory navigate={vi.fn()} />);

    const footer = within(screen.getByRole('contentinfo'));
    const link = footer.getByRole('link', { name: 'GitHub 仓库' });
    expect(link).toHaveAttribute('href', 'https://github.com/HWUDHOEF123/VeriTrace');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('offers the guide switch on an empty directory [09]', () => {
    resetStore({ cases: [] });
    render(<CaseDirectory navigate={vi.fn()} />);
    expect(screen.getByTestId('empty-cases-banner')).toBeVisible();
    const guide = screen.getByRole('switch', { name: '新手指引' });
    expect(guide).toBeChecked();
    expect(guide).toHaveAccessibleDescription('进入案件时显示');
  });

  it('[FE-21][F2] recovers from a render failure by retrying, changing cases, or returning to the directory', async () => {
    let broken = true;
    vi.mocked(GraphCanvas).mockImplementation(() => {
      if (broken) throw new Error('Graph render failed');
      return <p>图谱已呈现</p>;
    });
    const snapshot = makeSnapshot();
    const second = { ...snapshot, case: { ...snapshot.case, id: 'case-2' } };
    const selectCase = vi.fn(async (id: string | null) => {
      useWorkbenchStore.setState({ activeCaseId: id, snapshot: id ? second : null });
    });
    renderCaseApp(snapshot, { cases: [snapshot.case, second.case].map(toCaseSummary), selectCase });
    const error = await screen.findByRole('heading', { name: '无法加载案件。' });
    expect(error).toBeVisible();
    broken = false;
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('图谱已呈现')).toBeVisible();
    broken = true;
    act(() => useWorkbenchStore.setState({ rightPanelOpen: false }));
    expect(screen.getByRole('heading', { name: '无法加载案件。' })).toBeVisible();
    broken = false;
    act(() => {
      window.history.pushState(null, '', '/cases/case-2');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(await screen.findByText('图谱已呈现')).toBeVisible();
    broken = true;
    act(() => useWorkbenchStore.setState({ rightPanelOpen: true }));
    fireEvent.click(screen.getByRole('link', { name: '全部案件' }));
    expect(await screen.findByRole('heading', { name: '全部案件' })).toBeVisible();
    expect(window.location.pathname).toBe('/cases');
  });

  it('creates a private case using a selected IANA timezone [M2][F1]', async () => {
    const createNewCase = vi.fn().mockResolvedValue({
      ...makeSnapshot().case,
      id: 'case-new',
      name: '纽约调查案',
      timezone: 'America/New_York',
    });
    resetStore({ templates: [], createNewCase });

    const navigate = vi.fn();
    const account = { user: { id: 'owner-1', username: 'analyst' }, signOut: vi.fn() };
    render(<CaseDirectory navigate={navigate} account={account} />);
    expect(screen.getByRole('heading', { name: '我的案件' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /示例调查案件/ })).toHaveAttribute('href', '/cases/case-1');
    fireEvent.click(screen.getByRole('button', { name: '新建案件' }));
    const dialog = within(screen.getByRole('dialog', { name: '新建案件' }));
    const timezone = dialog.getByRole('combobox', { name: '时区' }) as HTMLSelectElement;
    expect(timezone).toBeVisible();
    expect(Array.from(timezone.options, option => option.value)).toEqual([
      'Asia/Shanghai', 'Asia/Tokyo', 'Europe/London', 'America/New_York', 'UTC',
    ]);
    expect(dialog.queryByLabelText('故事时间锚点')).not.toBeInTheDocument();

    const submit = dialog.getByRole('button', { name: '新建案件' });
    expect(submit).toBeDisabled();
    fireEvent.change(dialog.getByLabelText('案件名称'), { target: { value: ' 纽约调查案 ' } });
    fireEvent.change(timezone, { target: { value: 'America/New_York' } });
    fireEvent.click(submit);
    await waitFor(() => expect(createNewCase).toHaveBeenCalledExactlyOnceWith({
      name: '纽约调查案', timezone: 'America/New_York',
    }, expect.any(String)));
    expect(navigate).toHaveBeenCalledWith('/cases/case-new');
  });

  it.each(['Asia/Taipei', '', null])('uses Shanghai for an unavailable or unsupported browser timezone (%s) [M2][F1]', async timeZone => {
    const createNewCase = vi.fn().mockResolvedValue(null);
    resetStore({ templates: [], createNewCase });
    const navigate = vi.fn();
    render(<CaseDirectory navigate={navigate} />);
    const options = Intl.DateTimeFormat().resolvedOptions();
    const resolvedOptions = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
      .mockImplementationOnce(() => {
        if (timeZone === null) throw new Error('Browser timezone unavailable');
        return { ...options, timeZone };
      });
    try {
      fireEvent.click(screen.getByRole('button', { name: '新建案件' }));
      const dialog = within(screen.getByRole('dialog', { name: '新建案件' }));
      expect(dialog.getByRole('combobox', { name: '时区' })).toHaveValue('Asia/Shanghai');
      fireEvent.change(dialog.getByLabelText('案件名称'), { target: { value: '通用调查' } });
      fireEvent.click(dialog.getByRole('button', { name: '新建案件' }));
      await waitFor(() => expect(createNewCase).toHaveBeenCalledExactlyOnceWith({
        name: '通用调查', timezone: 'Asia/Shanghai',
      }, expect.any(String)));
      expect(await dialog.findByRole('alert')).toHaveTextContent('创建案件失败，请重试。');
      expect(navigate).not.toHaveBeenCalled();
    } finally {
      resolvedOptions.mockRestore();
    }
  });

  it('[F1][08] submits the Unicode brief once per attempt and only reuses keys for the same intent', async () => {
    const createNewCase = vi.fn()
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...makeSnapshot().case, id: 'case-new' });
    resetStore({ createNewCase });
    const navigate = vi.fn();
    render(<CaseDirectory navigate={navigate} />);
    const boundedBrief = '🔎'.repeat(4000);
    function open() {
      fireEvent.click(screen.getByRole('button', { name: '新建案件' }));
      const dialog = within(screen.getByRole('dialog', { name: '新建案件' }));
      const name = dialog.getByLabelText('案件名称');
      fireEvent.change(name, { target: { value: '新案' } });
      fireEvent.change(dialog.getByRole('combobox', { name: '时区' }), { target: { value: 'Asia/Shanghai' } });
      const brief = dialog.getByRole('textbox', { name: '案件指引（可选）' });
      fireEvent.change(brief, { target: { value: boundedBrief + '🔎' } });
      expect(brief).toHaveValue(boundedBrief);
      expect(dialog.getByText(/4,000/)).toHaveTextContent('4000 / 4,000');
      return { dialog, name, submit: dialog.getByRole('button', { name: '新建案件' }) };
    }
    const { dialog, name, submit } = open();
    async function failedSubmit() {
      fireEvent.click(submit);
      expect(await dialog.findByRole('alert')).toHaveTextContent('创建案件失败，请重试。');
    }
    await failedSubmit();
    expect(navigate).not.toHaveBeenCalled();
    expect(createNewCase).toHaveBeenCalledTimes(1);
    fireEvent.change(name, { target: { value: ' 新案 ' } });
    await failedSubmit();
    fireEvent.change(name, { target: { value: '另一个案件' } });
    await failedSubmit();
    fireEvent.click(dialog.getByRole('button', { name: '取消' }));
    fireEvent.click(open().submit);
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/cases/case-new'));
    const [first, retry, edited, reopened] = createNewCase.mock.calls;
    expect(first).toEqual([{ name: '新案', timezone: 'Asia/Shanghai', brief: boundedBrief }, expect.any(String)]);
    expect(retry).toEqual(first);
    expect(edited[0]).toEqual({ ...first[0], name: '另一个案件' });
    expect(reopened[0]).toEqual(first[0]);
    expect(new Set([first[1], edited[1], reopened[1]]).size).toBe(3);
    expect(createNewCase).toHaveBeenCalledTimes(4);
    expect(patchCase).not.toHaveBeenCalled();
  });

  it('does not display or search legacy template metadata in the directory [M2]', () => {
    render(<CaseDirectory navigate={vi.fn()} />);
    const search = screen.getByRole('searchbox', { name: '搜索案件' });
    expect(screen.queryByText(/企业尽调/)).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: 'general' } });
    expect(screen.getByText('没有匹配的案件')).toBeInTheDocument();
    fireEvent.change(search, { target: { value: '示例调查' } });
    expect(screen.getByRole('link', { name: /示例调查案件/ })).toBeInTheDocument();
  });

  it('splits live CaseDirectory into 我的案件 and 官方示例 and guards TopBar on read-only sample cases [F1][08][09]', () => {
    const sampleCase = {
      ...makeSnapshot().case,
      id: 'sample-1',
      name: '暴风雪山庄官方示例',
      is_sample: true,
      read_only: true,
    };
    const privateCase = {
      ...makeSnapshot().case,
      id: 'case-1',
      name: '我的私有案件',
      is_sample: false,
      read_only: false,
    };
    resetStore({
      appMode: 'live',
      cases: [privateCase, sampleCase].map(toCaseSummary),
      snapshot: { ...makeSnapshot(), case: sampleCase },
      activeCaseId: sampleCase.id,
    });

    const navigate = vi.fn();
    const account = { user: { id: 'owner-1', username: 'analyst' }, signOut: vi.fn() };
    const { rerender } = render(<CaseDirectory navigate={navigate} account={account} />);

    const myList = within(screen.getByRole('list', { name: '我的案件' }));
    expect(myList.getByRole('link', { name: /我的私有案件/ })).toHaveAttribute('href', '/cases/case-1');
    expect(myList.queryByText('官方示例 · 只读')).not.toBeInTheDocument();

    const sampleSection = within(screen.getByTestId('sample-cases-section'));
    expect(sampleSection.getByRole('heading', { name: '官方示例' })).toBeInTheDocument();
    expect(sampleSection.getByRole('link', { name: /暴风雪山庄官方示例/ })).toHaveAttribute('href', '/cases/sample-1');
    expect(sampleSection.getByText('官方示例 · 只读')).toBeInTheDocument();

    // When user has 0 private cases, empty-cases-banner is shown while sample section remains visible
    resetStore({
      appMode: 'live',
      cases: [toCaseSummary(sampleCase)],
      snapshot: { ...makeSnapshot(), case: sampleCase },
      activeCaseId: sampleCase.id,
    });
    rerender(<CaseDirectory navigate={navigate} account={account} />);
    expect(screen.getByTestId('empty-cases-banner')).toHaveTextContent('暂无调查案件');
    expect(screen.getByTestId('sample-cases-section')).toBeInTheDocument();

    // TopBar shows 官方示例 · 只读 badge and hides rename on read-only sample case
    rerender(
      <TopBar
        navigate={navigate}
        account={account}
        onOpenSettings={vi.fn()}
        onTogglePreview={vi.fn()}
      />,
    );
    expect(screen.getByRole('status', { name: '官方示例 · 只读' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '重命名案件' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '案件设置' })).toBeInTheDocument();
  });
});

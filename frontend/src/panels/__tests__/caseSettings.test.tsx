import { makeSnapshot, resetStore } from './harness';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, updateCaseSettings } from '../../api/client';
import { useWorkbenchStore } from '../../store/workbenchStore';
import { CaseSettingsModal } from '../CaseSettingsModal';
import { TopBar } from '../TopBar';

describe('VeriTrace M2 Panels & Modals', () => {
  it('includes appearance without case identity edits in settings [09]', () => {
    resetStore();
    const settings = within(render(<CaseSettingsModal open onClose={vi.fn()} />)
      .getByRole('dialog', { name: '案件设置' }));

    expect(settings.queryByRole('textbox', { name: '案件指引' })).not.toBeInTheDocument();
    expect(settings.queryByText('已知别名')).not.toBeInTheDocument();
    expect(settings.queryByText('名称归并')).not.toBeInTheDocument();
    expect(settings.getByRole('radiogroup', { name: '界面主题' })).toBeVisible();
    expect(settings.getByRole('radiogroup', { name: '画布底纹' })).toBeVisible();
    expect(settings.getAllByRole('button', { name: /^关闭$/ })).toHaveLength(1);
    expect(settings.queryByRole('button', { name: '取消' })).not.toBeInTheDocument();
  });

  it.each(['fixture', 'live'] as const)('keeps sample settings read-only in %s and changes appearance in preview without case writes [09]', (appMode) => {
    const updateBrief = vi.fn();
    const updateSettings = vi.fn();
    const snapshot = makeSnapshot();
    snapshot.case.is_sample = true;
    resetStore({ appMode, snapshot, workbenchTheme: 'dark', updateBrief, updateSettings });

    render(<>
      <TopBar navigate={vi.fn()} onOpenSettings={vi.fn()} onTogglePreview={vi.fn()} />
      <CaseSettingsModal open onClose={vi.fn()} />
    </>);

    const settings = within(screen.getByRole('dialog', { name: '案件设置' }));
    expect(settings.getByText(appMode === 'fixture' ? '离线演示 · 只读' : '官方示例 · 只读')).toBeVisible();
    for (const [name, selected] of [['信息抽取', '关闭'], ['矛盾分类', '低'], ['问答默认思考等级', '中']]) {
      const group = settings.getByRole('radiogroup', { name });
      expect(group).toHaveAttribute('aria-disabled', 'true');
      const radios = within(group).getAllByRole('radio');
      expect(radios.map(radio => radio.textContent)).toEqual(['关闭', '低', '中', '高']);
      for (const radio of radios) expect(radio).toBeDisabled();
      expect(within(group).getByRole('radio', { name: selected })).toBeChecked();
    }
    expect(settings.queryByText('LLM Model')).not.toBeInTheDocument();
    expect(settings.queryByText('Embedding Model')).not.toBeInTheDocument();
    expect(settings.queryByRole('button', { name: '保存' })).not.toBeInTheDocument();
    const themes = within(settings.getByRole('radiogroup', { name: '界面主题' }));
    const skins = within(settings.getByRole('radiogroup', { name: '画布底纹' }));
    fireEvent.click(themes.getByRole('radio', { name: '深色' }));
    fireEvent.click(skins.getByRole('radio', { name: '软木板' }));
    expect(useWorkbenchStore.getState()).toMatchObject({ themeMode: 'dark', workbenchStyle: 'investigation_board' });

    act(() => useWorkbenchStore.setState({ isPreview: true }));
    expect(screen.getAllByRole('button', { name: '案件设置' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: '外观' })).not.toBeInTheDocument();
    expect(settings.getAllByRole('radiogroup')).toHaveLength(2);
    expect(themes.getByRole('radio', { name: '深色' })).toBeChecked();
    expect(skins.getByRole('radio', { name: '软木板' })).toBeChecked();
    expect(settings.queryByText('时区与模型')).not.toBeInTheDocument();
    expect(settings.queryByText(snapshot.case.timezone)).not.toBeInTheDocument();
    expect(settings.queryByText('图片转录思考')).not.toBeInTheDocument();
    expect(settings.queryByRole('button', { name: '保存' })).not.toBeInTheDocument();
    fireEvent.click(themes.getByRole('radio', { name: '跟随系统' }));
    fireEvent.click(skins.getByRole('radio', { name: '纸面' }));
    expect(useWorkbenchStore.getState()).toMatchObject({ themeMode: 'system', workbenchStyle: 'document_canvas' });
    expect(updateBrief).not.toHaveBeenCalled();
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it('CaseSettingsModal respects provider thinking_levels and saves settings', async () => {
    let finishSave!: (result: boolean) => void;
    const updateSettings = vi.fn(() => new Promise<boolean>(resolve => { finishSave = resolve; }));
    const onClose = vi.fn();
    const snapshot = makeSnapshot();
    snapshot.case.settings.thinking.extraction = 'high';
    resetStore({ updateSettings, snapshot });

    render(<CaseSettingsModal open onClose={onClose} />);

    // 'high' is not in providerLLM.thinking_levels (['off', 'low', 'medium'])
    const extraction = within(screen.getByRole('radiogroup', { name: '信息抽取' }));
    const high = extraction.getByRole('radio', { name: '高' });
    const medium = extraction.getByRole('radio', { name: '中' });
    expect(high).toBeChecked();
    expect(high).toBeDisabled();
    expect(within(screen.getByRole('radiogroup', { name: '矛盾分类' }))
      .getByRole('radio', { name: '低' })).toBeChecked();
    expect(within(screen.getByRole('radiogroup', { name: '问答默认思考等级' }))
      .getByRole('radio', { name: '中' })).toBeChecked();
    expect(screen.queryByRole('button', { name: '保存' })).not.toBeInTheDocument();
    fireEvent.click(medium);
    expect(medium).toBeChecked();
    expect(medium).toBeEnabled();
    expect(updateSettings).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '取消' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(updateSettings).toHaveBeenCalledWith({
      version: snapshot.version,
      thinking: { extraction: 'medium', classification: 'low', qa_default: 'medium' },
    });
    for (const radio of extraction.getAllByRole('radio')) expect(radio).toBeDisabled();
    expect(screen.getByRole('button', { name: '保存中…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '取消' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '关闭' })).toBeDisabled();
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => finishSave(true));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('[FE-13][F1] rebases the thinking patch after a stale settings save', async () => {
    const onClose = vi.fn();
    const snapshot = makeSnapshot();
    const newer = makeSnapshot();
    newer.version++;
    newer.case.settings.thinking.classification = 'off';
    const refreshSnapshot = vi.fn(async () => { useWorkbenchStore.setState({ snapshot: newer }); });
    vi.mocked(updateCaseSettings).mockRejectedValueOnce(
      new ApiError(409, 'stale_version', 'Stale settings', { version: newer.version }),
    ).mockResolvedValueOnce({ version: newer.version + 1 });
    resetStore({ snapshot, refreshSnapshot, refreshSources: vi.fn() });
    render(<CaseSettingsModal open onClose={onClose} />);
    const extraction = within(screen.getByRole('radiogroup', { name: '信息抽取' }));
    const medium = extraction.getByRole('radio', { name: '中' });
    fireEvent.click(medium);
    const save = screen.getByRole('button', { name: '保存' });
    fireEvent.click(save);
    expect(await screen.findByRole('alert')).toHaveTextContent('数据已被更新，已为你载入最新版本，请确认后重试');
    expect(updateCaseSettings).toHaveBeenNthCalledWith(1, 'case-1', {
      version: 3, thinking: { extraction: 'medium', classification: 'low', qa_default: 'medium' },
    });
    expect(refreshSnapshot).toHaveBeenCalledWith(true, { targetVersion: 4 });
    expect(save).toBeDisabled();
    for (const radio of extraction.getAllByRole('radio')) expect(radio).toBeDisabled();
    expect(medium).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: '深色' }));
    expect(useWorkbenchStore.getState().themeMode).toBe('dark');
    expect(updateCaseSettings).toHaveBeenCalledTimes(1);
    expect(save).toBeDisabled();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '刷新并重新核对' }));
    await waitFor(() => expect(save).toBeEnabled());
    expect(medium).toBeChecked();
    expect(medium).toBeEnabled();
    expect(updateCaseSettings).toHaveBeenCalledTimes(1);
    fireEvent.click(save);
    expect(updateCaseSettings).toHaveBeenNthCalledWith(2, 'case-1', {
      version: 4, thinking: { extraction: 'medium', classification: 'off', qa_default: 'medium' },
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it('displays the configured models as read-only rows without disclosing hosts [10][F1]', () => {
    resetStore({
      providerLLM: {
        model: 'test-model',
        embedding_model: 'test-vector-model',
        thinking_levels: ['off'],
        recipient_hosts: ['text.example.test', 'vectors.example.test', 'text.example.test'],
      },
    });
    const settings = render(<CaseSettingsModal open onClose={vi.fn()} />);
    const model = screen.getByText('LLM Model').nextElementSibling;
    const embeddingModel = screen.getByText('Embedding Model').nextElementSibling;
    expect(model).not.toBeVisible();
    expect(embeddingModel).not.toBeVisible();
    fireEvent.click(screen.getByText('时区与模型'));
    expect(model).toBeVisible();
    expect(model).toHaveTextContent(/^test-model$/);
    expect(embeddingModel).toBeVisible();
    expect(embeddingModel).toHaveTextContent(/^test-vector-model$/);
    expect(screen.queryByText(/text\.example\.test|vectors\.example\.test|外发主机/)).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    act(() => useWorkbenchStore.setState({ appMode: 'fixture' }));
    expect(screen.queryByText(/LLM Model|Embedding Model|test-model|test-vector-model/)).not.toBeInTheDocument();
    expect(screen.queryByText('重点核查股权结构与关联交易。')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: '案件指引' })).not.toBeInTheDocument();
    expect(screen.queryByText('已知别名')).not.toBeInTheDocument();
    expect(screen.queryByText('名称归并')).not.toBeInTheDocument();
    settings.unmount();
  });

  it('omits the thinking group without provider metadata and keeps the reference available [09][10]', () => {
    resetStore({ providerLLM: null });
    render(<CaseSettingsModal open onClose={vi.fn()} />);

    expect(screen.getAllByRole('radiogroup')).toHaveLength(2);
    expect(screen.queryByRole('heading', { name: 'AI 思考强度' })).not.toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: '界面主题' })).toBeVisible();
    expect(screen.getByRole('radiogroup', { name: '画布底纹' })).toBeVisible();
    expect(screen.queryByText('调整仅对新任务生效。')).not.toBeInTheDocument();
    const vision = screen.getByText('图片转录思考');
    expect(vision).not.toBeVisible();
    fireEvent.click(screen.getByText('时区与模型'));
    expect(vision).toBeVisible();
    expect(screen.getByText('固定关闭')).toBeVisible();
    expect(screen.getByText('LLM Model').nextElementSibling).toHaveTextContent('暂无模型信息');
    expect(screen.getByText('Embedding Model').nextElementSibling).toHaveTextContent('暂无模型信息');
  });
});

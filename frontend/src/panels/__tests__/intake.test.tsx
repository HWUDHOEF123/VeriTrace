import { firstSeen, makeSnapshot, resetStore } from './harness';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, cancelSource, createSourceImport, extractExifCaptureTime, getSourceImport, retrySourceImportItem, uploadSourceImportItem } from '../../api/client';
import type { CreateSourceImportRequest, ImageDraft, Source, SourceImport } from '../../api/types';
import { zhCN } from '../../i18n/zh-CN';
import { IntakeTray } from '../../intake/IntakeTray';
import { SourceDetailView } from '../../inspector/SourceDetailView';
import { useWorkbenchStore } from '../../store/workbenchStore';
import { AddSourceModal } from '../AddSourceModal';
import { LeftPanel } from '../LeftPanel';
import { TopBar } from '../TopBar';

describe('VeriTrace M2 Panels & Modals', () => {
  it('prefills reimport metadata and retries the same correction with the same key [F1][R3]', async () => {
    const reimport: Source = {
      ...makeSnapshot().sources[0], title: '原信源', reference_time_ts: Date.UTC(2026, 5, 15, 6, 30, 47, 123),
      reliability_tier: 2, speaker: '原发言人', url: 'https://example.com/source', notes: '原备注',
    };
    const fetch = vi.fn().mockRejectedValueOnce(new Error('connection lost')).mockResolvedValueOnce(
      Response.json({ source_id: 'replacement', replaces_source_id: reimport.id }, { status: 202 }),
    );
    vi.stubGlobal('fetch', fetch);
    const onClose = vi.fn();
    resetStore({ refreshSources: vi.fn().mockResolvedValue(undefined) });
    render(<AddSourceModal open onClose={onClose} reimport={reimport} />);

    const form = within(screen.getByRole('dialog', { name: '以修正后的元数据重新导入' }));
    expect(form.getByRole('textbox', { name: '标题' })).toHaveValue(reimport.title);
    expect(form.getByRole('button', { name: '时间（Asia/Shanghai）' })).toHaveAccessibleDescription('2026-06-15 14:30');
    expect(form.getByRole('combobox', { name: '信源等级' })).toHaveValue('2');
    expect(form.getByLabelText('说话人')).toHaveValue(reimport.speaker);
    expect(form.getByLabelText('网址')).toHaveValue(reimport.url);
    expect(form.getByLabelText('备注')).toHaveValue(reimport.notes);
    expect(form.queryByRole('textbox', { name: '正文' })).not.toBeInTheDocument();

    fireEvent.click(within(form.getByRole('group', { name: /^参考时间$/ })).getByRole('button', { name: /^自动$/ }));
    fireEvent.change(form.getByRole('combobox', { name: '信源等级' }), { target: { value: '' } });
    fireEvent.change(form.getByLabelText('备注'), { target: { value: '' } });
    const submit = form.getByRole('button', { name: '确认重新导入' });
    fireEvent.click(submit);
    expect(await form.findByRole('alert')).toBeVisible();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(submit);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, request] = fetch.mock.calls[0];
    expect(url).toBe('/api/v1/cases/case-1/sources/' + reimport.id + '/reimport');
    expect(request.method).toBe('POST');
    expect(request.headers['Idempotency-Key']).toBeTruthy();
    expect(JSON.parse(request.body)).toEqual({ reference_time_ts: null, reliability_tier: null, notes: null });
    expect(fetch.mock.calls[1]).toEqual(fetch.mock.calls[0]);
  });

  it('submits pasted text with no title, reference time or tier [F1]', async () => {
    const submitDocumentOrNote = vi
      .fn()
      .mockResolvedValue({ source_id: 'src-new' });
    const onClose = vi.fn();

    resetStore({ submitDocumentOrNote });

    const originalTime = Date.UTC(2026, 5, 15, 6, 30, 47, 123);
    const now = vi.spyOn(Date, 'now').mockReturnValue(originalTime);
    render(<AddSourceModal open onClose={onClose} />);
    now.mockRestore();
    expect(screen.getByRole('region', { name: '拖入文件或整个文件夹' })).toBeVisible();
    expect(screen.getByRole('button', { name: '导入文件', pressed: true })).toBeVisible();
    expect(screen.queryByRole('region', { name: '粘贴文本' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '粘贴文本' }));
    expect(screen.queryByRole('region', { name: '拖入文件或整个文件夹' })).not.toBeInTheDocument();

    const manual = within(screen.getByRole('region', { name: '粘贴文本' }));
    const title = manual.getByRole('textbox', { name: /^标题$/ });
    expect(manual.getByLabelText('标题', { exact: true })).toBe(title);
    expect(title).not.toBeRequired();
    expect(title).toHaveAttribute('placeholder', '留空将自动生成标题');
    const body = manual.getByRole('textbox', { name: /^正文$/ });
    expect(body).toBeRequired();
    for (const field of [body]) {
      const marker = within(field.closest('label')!).getByText('*', { exact: true });
      expect(marker).toBeVisible();
      expect(marker).toHaveClass('si-required-mark');
      expect(marker).toHaveAttribute('aria-hidden', 'true');
    }
    const referenceTime = within(manual.getByRole('group', { name: /^参考时间$/ }));
    expect(referenceTime.getByRole('button', { name: /^自动$/, pressed: true })).toBeVisible();
    expect(manual.queryByRole('button', { name: '时间（Asia/Shanghai）' })).not.toBeInTheDocument();
    fireEvent.click(referenceTime.getByRole('button', { name: /^人工$/ }));
    const time = manual.getByRole('button', { name: '时间（Asia/Shanghai）' });
    expect(time).toHaveAccessibleDescription('2026-06-15 14:30');
    fireEvent.click(time);
    const picker = within(screen.getByRole('dialog', { name: '时间（Asia/Shanghai）' }));
    const selected = picker.getByRole('button', { name: '2026-06-15' });
    expect(selected).toHaveFocus();
    expect(selected).toHaveAttribute('aria-pressed', 'true');
    expect(picker.getByLabelText('小时')).toHaveValue('14');
    expect(picker.getByLabelText('分钟')).toHaveValue('30');
    expect(selected.closest('form')).toBeNull();
    fireEvent.click(picker.getByRole('button', { name: '确定' }));
    expect(time).toHaveFocus();
    expect(time).toHaveAttribute('aria-expanded', 'false');
    expect(submitDocumentOrNote).not.toHaveBeenCalled();
    fireEvent.change(body, { target: { value: '待核实线索文本' } });
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('信源类型')).not.toBeInTheDocument();
    expect(screen.getByText('更多选项').closest('details')).not.toHaveAttribute('open');
    expect(manual.getByLabelText('信源等级')).not.toBeVisible();
    const timeGroup = manual.getByRole('group', { name: '时间（Asia/Shanghai）' });
    expect(timeGroup).toContainElement(time);
    const help = within(timeGroup).getByRole('button', { name: '如何填写信源时间' });
    fireEvent.pointerEnter(help);
    expect(help).toHaveAttribute('aria-expanded', 'false');
    fireEvent.focus(help);
    expect(help).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(help);
    expect(help).toHaveAccessibleDescription(/照片拍摄时间.*批量导入/);
    fireEvent.pointerLeave(help);
    expect(help).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(help, { key: 'Escape' });
    expect(help).toHaveAttribute('aria-expanded', 'false');
    expect(help).toHaveFocus();
    expect(screen.getByRole('dialog', { name: '添加信源' })).toBeVisible();
    fireEvent.click(help);
    expect(help).toHaveAttribute('aria-expanded', 'true');
    fireEvent.pointerDown(title);
    expect(help).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(referenceTime.getByRole('button', { name: /^自动$/ }));
    expect(screen.queryByRole('checkbox', { name: /推测|推演/ })).not.toBeInTheDocument();
    fireEvent.click(manual.getByRole('button', { name: /^提交$/ }));

    await waitFor(() =>
      expect(submitDocumentOrNote).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'note',
          text: '待核实线索文本',
        }), expect.any(String),
      ),
    );
    expect(submitDocumentOrNote.mock.calls[0]?.[0]).not.toHaveProperty('title');
    expect(submitDocumentOrNote.mock.calls[0]?.[0]).not.toHaveProperty('reference_time_ts');
    expect(submitDocumentOrNote.mock.calls[0]?.[0]).not.toHaveProperty('reliability_tier');
    expect(submitDocumentOrNote.mock.calls[0]?.[0]).not.toHaveProperty('source_type');
    expect(submitDocumentOrNote.mock.calls[0]?.[0]).not.toHaveProperty('speculative');
    expect(submitDocumentOrNote.mock.calls[0]?.[0]).not.toHaveProperty('synthetic');
    expect(createSourceImport).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('LeftPanel triggers onOpenDraft when clicking a pending image draft', () => {
    const onOpenDraft = vi.fn();
    render(
      <LeftPanel
        onJumpToEntity={vi.fn()}
        onOpenDraft={onOpenDraft}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '图片 1', expanded: false }));
    const draft = screen.getByRole('button', { name: '图片草稿 #draft-12' });
    expect(draft.closest('li')?.textContent).toBe('图片草稿 #draft-12');
    fireEvent.click(draft);
    expect(onOpenDraft).toHaveBeenCalledWith('draft-12345678');
  });

  it('AddSourceModal opens directly in Step 2 when initialDraftId is provided', () => {
    resetStore({
      drafts: [
        {
          id: 'draft-12345678',
          status: 'awaiting_review',
          expires_at_ts: 1_800_000_000_000, machine_text: '机器正文',
          images: [
            {
              image_id: 'img-existing',
              original_text: '已有识别原文',
              description_zh: '已有图片描述',
              detected_dates: [],
            },
          ],
          reviewed_text: '已有复核内容',
        },
      ],
    });

    render(
      <AddSourceModal
        open
        onClose={vi.fn()}
        initialDraftId="draft-12345678"
      />,
    );

    expect(screen.getByTestId('draft-status-badge')).toHaveTextContent('待复核');
    fireEvent.click(screen.getByRole('radio', { name: '机器识别' }));
    expect(screen.getByText(/已有图片描述/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: '人工校对' }));
    expect(
      (screen.getByLabelText('复核文本（摄入正文）') as HTMLTextAreaElement).value,
    ).toBe('已有复核内容');
  });

  it('sends one standalone image retry and ignores its reply after switching cases [F1][08]', async () => {
    const failed: ImageDraft = {
      id: 'draft-retry-switch', status: 'failed', review_version: 'failed-review',
      expires_at_ts: 1_900_000_000_000, machine_text: '',
      images: [{ image_id: 'failed-image', original_text: '', description_zh: '', detected_dates: [], error: 'provider_timeout' }],
    };
    let complete!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { complete = resolve; });
    const fetch = vi.fn((url: string, _options?: RequestInit) => url.endsWith('/retry')
      ? pending : Promise.resolve(new Response(null, { status: 404 })));
    vi.stubGlobal('fetch', fetch);
    const refreshDrafts = vi.fn().mockResolvedValue(undefined);
    resetStore({ drafts: [failed], refreshDrafts });
    render(<AddSourceModal open initialDraftId={failed.id} onClose={vi.fn()} />);
    const retry = screen.getByRole('button', { name: '重试识别' });
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(retry).toBeDisabled();
    expect(fetch.mock.calls.filter(([url]) => url.endsWith('/retry'))).toEqual([
      ['/api/v1/cases/case-1/image-drafts/' + failed.id + '/retry', { method: 'POST' }],
    ]);
    const other = makeSnapshot();
    other.case.id = 'case-2';
    act(() => useWorkbenchStore.setState({ activeCaseId: other.case.id, snapshot: other, drafts: [] }));
    const refreshesAfterSwitch = refreshDrafts.mock.calls.length;
    await act(async () => complete(Response.json({ ...failed, status: 'awaiting_review', review_version: 'retried' })));
    expect(useWorkbenchStore.getState().drafts).toEqual([]);
    expect(refreshDrafts).toHaveBeenCalledTimes(refreshesAfterSwitch);
  });

  it('directs analysts to reimport when the failed draft has no usable original [F1][08]', () => {
    const draft: ImageDraft = {
      id: 'draft-no-original', status: 'failed', expires_at_ts: 1_900_000_000_000, machine_text: '', images: [],
    };
    resetStore({ drafts: [draft] });
    render(<AddSourceModal open initialDraftId={draft.id} onClose={vi.fn()} />);
    expect(screen.getByRole('alert')).toHaveTextContent('请重新导入原图');
    expect(screen.queryByRole('button', { name: '重试识别' })).not.toBeInTheDocument();
  });

  it('keeps the version of local edits across a background draft refresh [F1][M2]', async () => {
    const initial: ImageDraft = {
      id: 'draft-12345678', status: 'awaiting_review', expires_at_ts: 1_800_000_000_000, machine_text: '机器正文',
      images: [], reviewed_text: '初次复核', review_version: 'version-one',
    };
    const latest = { ...initial, reviewed_text: '另一页保存的正文', review_version: 'version-two' };
    const updateImageDraft = vi.fn().mockRejectedValue(
      new ApiError(409, 'invalid_state', 'Draft changed', { reason: 'image_draft_changed' }),
    );
    const confirmImageDraft = vi.fn();
    const close = vi.fn();
    resetStore({ drafts: [initial], updateImageDraft, confirmImageDraft });
    render(<AddSourceModal open onClose={close} initialDraftId={initial.id} />);
    const review = screen.getByLabelText('复核文本（摄入正文）');
    const confirm = screen.getByRole('button', { name: '确认并摄入' });
    fireEvent.change(review, { target: { value: '本页保留的修改' } });
    act(() => useWorkbenchStore.setState({ drafts: [latest] }));
    fireEvent.click(confirm);

    expect(await screen.findByRole('alert')).toHaveTextContent('请刷新并重新核对');
    expect(updateImageDraft).toHaveBeenCalledExactlyOnceWith(initial.id, {
      reviewed_text: '本页保留的修改', expected_review_version: 'version-one',
    }, { rethrow: true });
    expect(review).toHaveValue('本页保留的修改');
    expect(confirm).toBeDisabled();
    expect(confirmImageDraft).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it('prefills review with the same full text used by machine intake [F1][08]', () => {
    const machine_text = '画面描述：盖章文件\n原文转录：\n收到\n识别日期：2026-10-01';
    const draft: ImageDraft = {
      id: 'draft-machine', status: 'awaiting_review', expires_at_ts: firstSeen,
      images: [{ image_id: 'one', description_zh: '盖章文件', original_text: '收到', detected_dates: ['2026-10-01'] }],
      machine_text,
    };
    resetStore({ drafts: [draft] });
    render(<AddSourceModal open initialDraftId={draft.id} onClose={vi.fn()} />);
    expect(screen.getByLabelText('复核文本（摄入正文）')).toHaveValue(machine_text);
  });

  it('saves an accepted prefilled review and confirms against the saved version [F1]', async () => {
    const draft: ImageDraft = {
      id: 'draft-prefilled', status: 'awaiting_review', expires_at_ts: firstSeen,
      images: [], machine_text: '画面描述：盖章文件\n原文转录：收到', review_version: 'review-one',
    };
    const updateImageDraft = vi.fn().mockResolvedValue({ ...draft, review_version: 'review-two' });
    const confirmImageDraft = vi.fn().mockResolvedValue({ source_id: 'reviewed-source' });
    const close = vi.fn();
    resetStore({ drafts: [draft], updateImageDraft, confirmImageDraft });
    render(<AddSourceModal open initialDraftId={draft.id} onClose={close} />);
    expect(screen.getByLabelText('复核文本（摄入正文）')).toHaveValue(draft.machine_text);
    fireEvent.click(screen.getByRole('button', { name: '确认并摄入' }));

    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(updateImageDraft).toHaveBeenCalledExactlyOnceWith(draft.id, {
      reviewed_text: draft.machine_text, expected_review_version: 'review-one',
    }, { rethrow: true });
    expect(confirmImageDraft).toHaveBeenCalledExactlyOnceWith(draft.id,
      expect.objectContaining({ skip_review: false, expected_review_version: 'review-two' }), undefined, { rethrow: true });
  });

  it('edits legacy multi-page image reviews by page and saves one ordered body [F1]', async () => {
    const initial = {
      id: 'draft-pages', status: 'awaiting_review', expires_at_ts: firstSeen,
      images: ['识别甲', '识别乙'].map((original_text, index) => ({
        image_id: 'page-' + index, original_text, description_zh: '', detected_dates: [],
      })),
      review_version: 'review-one',
    } as unknown as ImageDraft;
    const updateImageDraft = vi.fn().mockResolvedValue({ ...initial, review_version: 'review-two' });
    resetStore({ drafts: [initial], updateImageDraft });
    render(<AddSourceModal open initialDraftId={initial.id} onClose={vi.fn()} />);
    const editor = within(screen.getByRole('group', { name: '复核文本（摄入正文）' }));
    fireEvent.click(screen.getByRole('button', { name: '填入识别原文' }));
    expect(editor.getByRole('textbox', { name: '图片 1' })).toHaveValue('识别甲');
    fireEvent.change(editor.getByRole('textbox', { name: '图片 2' }), { target: { value: '校对乙' } });
    fireEvent.click(screen.getByRole('button', { name: '保存复核文本' }));
    await waitFor(() => expect(updateImageDraft).toHaveBeenCalledExactlyOnceWith(initial.id, {
      reviewed_text: '识别甲\n\n校对乙', expected_review_version: 'review-one',
    }, { rethrow: true }));
    expect(editor.getByRole('textbox', { name: '图片 2' })).toHaveValue('校对乙');
  });

  function localFile(path: string, type = 'text/plain') {
    const file = new File(['示例'], path.split('/').at(-1)!, { type, lastModified: 9000 });
    Object.defineProperty(file, 'webkitRelativePath', { value: path });
    return file;
  }
  function manifest(body: CreateSourceImportRequest): SourceImport {
    return { name: body.name, id: 'import-1', created_at_ts: 123, items: body.items.map(item => ({
      ...item, reference_time_ts: item.reference_time_ts ?? null, exif_capture_time: item.exif_capture_time ?? null, notes: item.notes ?? null, reliability_tier: item.reliability_tier ?? null, speaker: item.speaker ?? null,
      review: item.review ?? false, status: 'awaiting_upload', source_id: null, draft_id: null, error: null,
    })) };
  }
  function mockImport() {
    let saved: SourceImport;
    vi.mocked(createSourceImport).mockImplementation(async (_caseId, body) => { saved = manifest(body); return saved; });
    vi.mocked(uploadSourceImportItem).mockImplementation(async (_caseId, _id, itemId) => {
      return { ...saved.items.find(item => item.id === itemId)!, status: 'queued', source_id: 'src-' + itemId };
    });
  }
  function pick(files: File[], folder = false) {
    fireEvent.change(screen.getByLabelText(folder ? '选择文件夹' : '选择文件', { selector: 'input' }), { target: { files } });
  }

  it('offers DOCX in the picker and imports it as a document while explaining how to convert .doc [F1]', async () => {
    mockImport();
    render(<AddSourceModal open onClose={vi.fn()} />);
    const picker = screen.getByLabelText<HTMLInputElement>('选择文件', { selector: 'input' });
    expect(picker.accept.split(',')).toContain('.docx');
    expect(picker.accept.split(',')).not.toContain('.doc');
    const word = localFile('案卷.DOCX', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    pick([word, localFile('旧案卷.doc')]);
    expect(screen.getByText(/请先另存为 \.docx 或 \.pdf/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '仅导入有效项（1）' }));
    await waitFor(() => expect(uploadSourceImportItem).toHaveBeenCalledWith(
      'case-1', 'import-1', expect.any(String), [word], 'document', expect.any(AbortSignal),
    ));
    expect(vi.mocked(createSourceImport).mock.lastCall?.[1].items).toEqual([
      expect.objectContaining({ paths: ['案卷.DOCX'], kind: 'document' }),
    ]);
  });

  it('preflights a folder, retains paths and sends one item per file with shared and individual metadata [F1/M2]', async () => {
    mockImport();
    const snapshot = makeSnapshot();
    const anchor = Date.UTC(2025, 0, 1, 16);
    resetStore({ snapshot });
    const now = vi.spyOn(Date, 'now').mockReturnValue(anchor + 36 * 3_600_000);
    render(<AddSourceModal open onClose={vi.fn()} />);
    now.mockRestore();
    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.getByLabelText('选择文件夹', { selector: 'input' })).toHaveAttribute('webkitdirectory');
    const a = localFile('材料/a/记录.markdown'), b = localFile('材料/b/记录.markdown'), image = localFile('材料/照片.png', 'image/png');
    const oversized = localFile('材料/大图.png', 'image/png');
    Object.defineProperty(oversized, 'size', { value: 11 * 1024 * 1024 });
    pick([a, b, image, oversized, localFile('材料/tool.exe')], true);
    expect(screen.getByRole('button', { name: '仅导入有效项（3）' })).toBeEnabled();
    screen.getByText('已跳过 · 2 个文件').closest('details')!.open = true;
    expect(screen.getByText('图片超过 10 MB 上限')).toBeInTheDocument();
    expect(screen.getByText('不支持此文件格式')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '移除 材料/大图.png' }));
    expect(screen.getByText('已跳过 · 1 个文件')).toBeInTheDocument();
    expect(screen.getByText('更多设置').closest('details')).not.toHaveAttribute('open');
    fireEvent.click(within(screen.getByRole('group', { name: /^参考时间$/ })).getByRole('button', { name: /^人工$/ }));
    expect(within(screen.getByText('导入预览').closest('fieldset')!)
      .getByRole('button', { name: '时间（Asia/Shanghai）' })).toHaveAccessibleDescription('2025-01-03 12:00');
    const first = within(screen.getByTitle(a.webkitRelativePath).closest('article')!);
    fireEvent.click(first.getByRole('button', { name: '编辑信源信息' }));
    fireEvent.click(first.getByRole('radio', { name: 'T1' }));
    fireEvent.change(first.getByLabelText('备注'), { target: { value: '原件' } });
    fireEvent.click(screen.getByRole('button', { name: '仅导入有效项（3）' }));
    const create = vi.mocked(createSourceImport);
    await waitFor(() => expect(vi.mocked(uploadSourceImportItem).mock.calls.slice(-3).map(call => call[3])).toEqual([[a], [b], [image]]));
    const [caseId, body, key] = create.mock.lastCall!;
    expect(caseId).toBe('case-1'); expect(key).toMatch(/^[a-f0-9-]{36}$/i);
    expect(body.name).toBe('材料');
    expect(body.items.map(i => [i.paths, i.kind, i.reliability_tier, i.notes, i.review, i.reference_time_ts])).toEqual([
      [[a.webkitRelativePath], 'document', 1, '原件', false, anchor + 36 * 3_600_000],
      [[b.webkitRelativePath], 'document', null, null, false, anchor + 36 * 3_600_000],
      [[image.webkitRelativePath], 'image', null, null, false, anchor + 36 * 3_600_000],
    ]);
    expect(screen.getByText('已入图 0 · 处理中 3 · 需处理 0')).toBeInTheDocument();
    expect(screen.getByText('已跳过 · 1 个文件')).toBeInTheDocument();
  });

  it('reads every directory-reader batch and nested path; rejects an eleven-page group but allows separate images [F1]', async () => {
    const fileEntry = (file: File) => ({ isFile: true, name: file.name, file: (cb: (file: File) => void) => cb(file) });
    function directory(name: string, pages: unknown[][]) {
      const readEntries = vi.fn((cb: (entries: unknown[]) => void) => cb(pages.shift() ?? []));
      return { isFile: false, name, createReader: () => ({ readEntries }), readEntries };
    }
    const pages = Array.from({ length: 11 }, (_, i) => fileEntry(localFile(i + '.png', 'image/png')));
    const sub = directory('二层', [pages.slice(1), []]);
    const root = directory('卷宗', [[pages[0]], [sub], []]);
    render(<AddSourceModal open onClose={vi.fn()} />);
    fireEvent.drop(screen.getByRole('region', { name: '拖入文件或整个文件夹' }), {
      dataTransfer: { items: [{ kind: 'file', webkitGetAsEntry: () => root }], files: [] },
    });
    await screen.findByTitle('卷宗/二层/10.png');
    expect(root.readEntries).toHaveBeenCalledTimes(3);
    expect(sub.readEntries).toHaveBeenCalledTimes(2);
    for (const cb of screen.getAllByRole('checkbox', { name: /选择合页/ })) fireEvent.click(cb);
    fireEvent.click(screen.getByRole('button', { name: /合为多页图片/ }));
    expect(screen.getByRole('alert')).toHaveTextContent('2–10 页');
    const table = within(screen.getByRole('table', { name: '导入预览' }));
    expect(table.getAllByRole('row')).toHaveLength(12);
    fireEvent.click(screen.getByRole('checkbox', { name: '选择合页 卷宗/二层/10.png' }));
    fireEvent.click(screen.getByRole('button', { name: /合为多页图片/ }));
    expect(table.getAllByRole('row')).toHaveLength(3);
    mockImport();
    const row = within(table.getAllByRole('row')[1]);
    fireEvent.click(row.getByLabelText('图片先审后入'));
    fireEvent.click(screen.getByRole('button', { name: '开始导入' }));
    await screen.findByText('已入图 0 · 处理中 2 · 需处理 0');
    const items = vi.mocked(createSourceImport).mock.lastCall![1].items;
    expect(items.map(i => [i.paths.length, i.review])).toEqual([[10, true], [1, false]]);
    expect(items[0].paths.slice(0, 2)).toEqual(['卷宗/0.png', '卷宗/二层/1.png']);
  });

  it('waits for background EXIF hints and keeps per-file date overrides independent [F1]', async () => {
    const automatic = localFile('scene.jpg', 'image/jpeg');
    const dated = localFile('dated.jpg', 'image/jpeg');
    const withoutExif = localFile('unreadable.jpg', 'image/jpeg');
    let resolveExif!: (value: string) => void;
    vi.mocked(extractExifCaptureTime)
      .mockImplementationOnce(() => new Promise(resolve => { resolveExif = resolve; }))
      .mockResolvedValueOnce('2026-11-02T09:30')
      .mockRejectedValueOnce(new Error('Unreadable EXIF'));
    mockImport();
    const defaultDate = Date.UTC(2025, 7, 15, 1, 30);
    const now = vi.spyOn(Date, 'now').mockReturnValue(defaultDate);
    render(<AddSourceModal open onClose={vi.fn()} />);
    now.mockRestore();
    pick([automatic, dated, withoutExif]);
    expect(extractExifCaptureTime).toHaveBeenCalledTimes(3);
    expect(within(screen.getByRole('group', { name: /^参考时间$/ })).getByRole('button', { name: /^自动$/, pressed: true })).toBeVisible();
    expect(screen.queryByRole('button', { name: '时间（Asia/Shanghai）' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('exif-time-suggestion')).not.toBeInTheDocument();
    const row = within(screen.getByText(dated.name).closest('article')!);
    fireEvent.click(row.getByRole('button', { name: '编辑信源信息' }));
    fireEvent.click(row.getByRole('checkbox', { name: '单独设置参考时间' }));
    expect(row.getByRole('button', { name: '时间（Asia/Shanghai）' })).toHaveAccessibleDescription('2025-08-15 09:30');
    fireEvent.click(screen.getByRole('button', { name: '开始导入' }));
    expect(createSourceImport).not.toHaveBeenCalled();
    await act(async () => resolveExif('2026-11-01T10:20'));
    await screen.findByText('已入图 0 · 处理中 3 · 需处理 0');
    const items = vi.mocked(createSourceImport).mock.lastCall![1].items;
    expect(items.map(item => [item.paths[0], item.reference_time_ts, item.exif_capture_time, item.review])).toEqual([
      [automatic.name, undefined, '2026-11-01T10:20', false],
      [dated.name, defaultDate, '2026-11-02T09:30', false],
      [withoutExif.name, undefined, undefined, false],
    ]);
  });

  it('keeps a confirmed selection after closing while its EXIF hint is still pending [F1]', async () => {
    let finishExif!: (hint: string) => void;
    vi.mocked(extractExifCaptureTime).mockImplementationOnce(() => new Promise(resolve => { finishExif = resolve; }));
    mockImport();
    const modal = render(<AddSourceModal open onClose={vi.fn()} />);
    const photo = localFile('带时间的截图.jpg', 'image/jpeg');
    pick([photo]);
    fireEvent.click(screen.getByRole('button', { name: '开始导入' }));
    modal.unmount();
    expect(createSourceImport).not.toHaveBeenCalled();
    await act(async () => finishExif('2026-11-01T10:20'));
    expect(createSourceImport).toHaveBeenCalledOnce();
    expect(vi.mocked(createSourceImport).mock.lastCall?.[1].items[0].exif_capture_time).toBe('2026-11-01T10:20');
    expect(vi.mocked(uploadSourceImportItem).mock.lastCall?.[3]).toEqual([photo]);
  });

  it('blocks dialog dismissal until the import manifest is accepted, then allows background uploads [F1][09]', async () => {
    const onClose = vi.fn();
    let accept!: () => void;
    vi.mocked(createSourceImport).mockImplementationOnce((_caseId, body) => new Promise(resolve => {
      accept = () => resolve(manifest(body));
    }));
    vi.mocked(uploadSourceImportItem).mockImplementationOnce(() => new Promise(() => undefined));
    render(<AddSourceModal open onClose={onClose} />);
    const dialog = screen.getByRole('dialog', { name: '添加信源' });
    const closeButton = within(dialog).getByRole('button', { name: '关闭' });
    pick([localFile('档案.txt')]);
    fireEvent.click(within(dialog).getByRole('button', { name: '开始导入' }));
    await waitFor(() => expect(createSourceImport).toHaveBeenCalledOnce());
    expect(closeButton).toBeDisabled();
    fireEvent.click(closeButton);
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => accept());
    expect(uploadSourceImportItem).toHaveBeenCalledOnce();
    expect(closeButton).toBeEnabled();
    fireEvent.click(closeButton);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('applies metadata only to selected rows and silently skips system files [F1]', async () => {
    mockImport();
    render(<AddSourceModal open onClose={vi.fn()} />);
    pick(['案卷/a.txt', '案卷/b.txt', '案卷/.DS_Store', '案卷/Thumbs.db', '案卷/desktop.ini'].map(path => localFile(path)), true);
    expect(screen.getByText('已跳过 · 3 个文件')).toBeVisible();
    expect(screen.queryByTitle('案卷/.DS_Store')).not.toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('group', { name: /^参考时间$/ })).getByRole('button', { name: /^人工$/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 案卷/a.txt' }));
    const batch = within(screen.getByRole('region', { name: '已选 1 项' }));
    fireEvent.change(batch.getByRole('combobox', { name: '信源等级' }), { target: { value: '2' } });
    fireEvent.click(batch.getByRole('button', { name: '应用到所选条目' }));
    fireEvent.click(screen.getByRole('button', { name: '仅导入有效项（2）' }));
    await waitFor(() => expect(createSourceImport).toHaveBeenCalledOnce());
    expect(vi.mocked(createSourceImport).mock.lastCall?.[1].items.map(item =>
      [item.paths[0], item.reliability_tier, typeof item.reference_time_ts])).toEqual([
      ['案卷/a.txt', 2, 'undefined'], ['案卷/b.txt', null, 'number'],
    ]);
  });

  it('caps simultaneous uploads, leaves a failed item retryable and continues with later items [F1/M1]', async () => {
    mockImport();
    const releases: (() => void)[] = [];
    let inFlight = 0, high = 0;
    vi.mocked(uploadSourceImportItem).mockImplementation(async (_caseId, _id, itemId, files) => {
      high = Math.max(high, ++inFlight);
      await new Promise<void>(resolve => releases.push(resolve));
      inFlight--;
      if (files[0].name === '1.png') throw new ApiError(422, 'invalid_state', 'Image was not sanitized', { reason: 'image_not_sanitized' });
      const result = manifest(vi.mocked(createSourceImport).mock.lastCall![1]);
      return { ...result.items.find(i => i.id === itemId)!, status: 'queued' };
    });
    render(<AddSourceModal open onClose={vi.fn()} />);
    pick(Array.from({ length: 5 }, (_, i) => localFile(i + '.png', 'image/png')));
    fireEvent.click(screen.getByRole('button', { name: '开始导入' }));
    await waitFor(() => expect(releases).toHaveLength(3));
    await act(async () => { releases.splice(0).forEach(r => r()); });
    expect(releases).toHaveLength(2);
    await act(async () => { releases.splice(0).forEach(r => r()); });
    expect(high).toBe(3);
    expect(screen.getByText('已入图 0 · 处理中 4 · 需处理 1')).toBeInTheDocument();
    expect(screen.getByText('图片未通过元数据清洗检查，请重新导入原图。')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '继续上传' })).toBeEnabled();
  });

  it('resumes with exact relative paths, skips existing sources and retries a persisted partial source without files [F1]', async () => {
    const batch: SourceImport = manifest({ name: '批次甲', items: ['root/first/report.txt', 'root/second/report.txt'].map((p, i) => ({
      id: 'id' + i, paths: [p], kind: 'document', title: p, reference_time_ts: 1,
    })) });
    batch.items[0] = { ...batch.items[0], status: 'partial', source_id: 'src-1' };
    vi.mocked(getSourceImport).mockResolvedValue(batch);
    vi.mocked(retrySourceImportItem).mockResolvedValue({ ...batch.items[0], status: 'processing' });
    vi.mocked(uploadSourceImportItem).mockClear().mockResolvedValue({ ...batch.items[1], status: 'duplicate', source_id: 'existing' });
    const close = vi.fn();
    resetStore({ rightPanelOpen: false });
    render(<AddSourceModal open onClose={close} initialImportId={batch.id} />);
    await screen.findByText('已入图 0 · 处理中 0 · 需处理 2');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByText('摄入中');
    expect(retrySourceImportItem).toHaveBeenCalledWith('case-1', batch.id, 'id0');
    pick([localFile('report.txt')]);
    expect(screen.getByRole('alert')).toHaveTextContent('未找到路径匹配');
    expect(screen.queryByRole('button', { name: '继续上传' })).toBeNull();
    const second = localFile('root/second/report.txt');
    pick([localFile('root/first/report.txt'), second], true);
    fireEvent.click(screen.getByRole('button', { name: '继续上传' }));
    await screen.findByText('内容重复');
    expect(uploadSourceImportItem).toHaveBeenCalledExactlyOnceWith('case-1', batch.id, 'id1', [second], 'document', expect.any(AbortSignal));
    fireEvent.click(screen.getByRole('button', { name: '查看已有信源' }));
    expect(useWorkbenchStore.getState().selectedSourceId).toBe('existing');
    expect(useWorkbenchStore.getState().rightPanelOpen).toBe(true);
    expect(close).toHaveBeenCalledOnce();
  });

  it('opens existing manual review with the persisted import metadata, edits and confirms notes [F1]', async () => {
    const batch = manifest({ name: '照片', items: [{ id: 'p1', title: '合同', paths: ['root/1.jpg'], kind: 'image',
      reference_time_ts: 1110123, exif_capture_time: '2025-01-01T09:00', reliability_tier: 2, speaker: '法务部', notes: '复印件', review: true }] });
    batch.items[0] = { ...batch.items[0], status: 'awaiting_review', draft_id: 'draft-12345678' };
    vi.mocked(getSourceImport).mockResolvedValue(batch);
    const updateImageDraft = vi.fn().mockResolvedValue({ id: 'draft-12345678', reviewed_text: '核对原文' });
    const confirmImageDraft = vi.fn().mockResolvedValue({ source_id: 'source-1' });
    resetStore({ confirmImageDraft, updateImageDraft });
    render(<AddSourceModal open onClose={vi.fn()} initialImportId={batch.id} />);
    fireEvent.click(await screen.findByRole('button', { name: '打开图片复核' }));
    expect(screen.getByLabelText('标题')).toHaveValue('合同');
    expect(screen.getByLabelText('标题')).toBeRequired();
    expect(within(screen.getByRole('group', { name: /^参考时间$/ })).getByRole('button', { name: /^人工$/, pressed: true })).toBeVisible();
    expect(screen.getByLabelText('备注')).toHaveValue('复印件');
    expect(screen.queryByRole('checkbox', { name: /推测|推演/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '时间（Asia/Shanghai）' }));
    const picker = within(screen.getByRole('dialog', { name: '时间（Asia/Shanghai）' }));
    fireEvent.click(picker.getByRole('button', { name: '确定' }));
    fireEvent.change(screen.getByLabelText('复核文本（摄入正文）'), { target: { value: '核对原文' } });
    fireEvent.change(screen.getByLabelText('备注'), { target: { value: '已确认' } });
    fireEvent.click(screen.getByRole('button', { name: '确认并摄入' }));
    await waitFor(() => expect(confirmImageDraft).toHaveBeenCalledWith('draft-12345678', expect.objectContaining({
      title: '合同', notes: '已确认', reliability_tier: 2, speaker: '法务部', skip_review: false, reference_time_ts: 1110123,
      exif_capture_time: '2025-01-01T09:00',
    }), undefined, { rethrow: true }));
    expect(confirmImageDraft.mock.calls[0]?.[1]).not.toHaveProperty('speculative');
    expect(confirmImageDraft.mock.calls[0]?.[1]).not.toHaveProperty('synthetic');
    expect(updateImageDraft).toHaveBeenCalledWith('draft-12345678', { reviewed_text: '核对原文' }, { rethrow: true });
  });

  it('drops late manifest creation after a case switch and does not launch pending uploads [F1]', async () => {
    let resolve!: (result: SourceImport) => void;
    vi.mocked(createSourceImport).mockImplementation(() => new Promise(done => { resolve = done; }));
    vi.mocked(uploadSourceImportItem).mockClear();
    const refresh = vi.fn();
    resetStore({ refreshSourceImports: refresh });
    render(<AddSourceModal open onClose={vi.fn()} />);
    pick([localFile('私有文件.txt')]);
    fireEvent.click(screen.getByRole('button', { name: '开始导入' }));
    await waitFor(() => expect(createSourceImport).toHaveBeenCalledOnce());
    const result = manifest(vi.mocked(createSourceImport).mock.lastCall![1]);
    const snapshot = makeSnapshot(); snapshot.case.id = 'case-2';
    act(() => useWorkbenchStore.setState({ activeCaseId: 'case-2', snapshot }));
    await act(async () => resolve(result));
    expect(uploadSourceImportItem).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(screen.queryByText(/私有文件/)).toBeNull();
    expect(screen.getByRole('button', { name: '选择文件夹' })).toBeInTheDocument();
  });
  it('blocks ambiguous paths until removal and reuses the manifest key after an ambiguous create failure [F1]', async () => {
    mockImport();
    vi.mocked(createSourceImport).mockRejectedValueOnce(new Error('连接中断'));
    render(<AddSourceModal open onClose={vi.fn()} />);
    pick([localFile('案卷/记录.txt'), localFile('案卷/记录.txt'), localFile('案卷/.DS_Store')], true);
    expect(screen.getAllByText(/已选择同一路径/)).toHaveLength(2);
    expect(screen.getByRole('button', { name: /仅导入有效项/ })).toBeDisabled();
    fireEvent.click(screen.getAllByRole('button', { name: '移除 案卷/记录.txt' })[1]);
    fireEvent.click(screen.getByRole('button', { name: '仅导入有效项（1）' }));
    await screen.findByText('处理失败，可重试');
    fireEvent.click(screen.getByRole('button', { name: '仅导入有效项（1）' }));
    await screen.findByText('已入图 0 · 处理中 1 · 需处理 0');
    const calls = vi.mocked(createSourceImport).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(calls[1]);
    expect(uploadSourceImportItem).toHaveBeenCalledOnce();
  });

  it('translates durable receipt errors and falls back for unknown reasons [F1]', async () => {
    const errors = ['draft_expired', 'transcription_failed', 'confirmation_failed', 'invalid_pdf_magic',
      'binary_text_rejected', 'invalid_utf8', '第 2 页无法辨认'];
    const batch = manifest({ name: '修复', items: errors.map((error, i) => ({
      id: 'p' + i, paths: [i + '.txt'], kind: 'document', title: '文件 ' + i, notes: error, reference_time_ts: 1,
    })) });
    batch.items = batch.items.map((i, n) => ({ ...i, error: errors[n], status: 'failed' }));
    vi.mocked(getSourceImport).mockResolvedValue(batch);
    render(<AddSourceModal open onClose={vi.fn()} initialImportId={batch.id} />);
    await screen.findByText('已入图 0 · 处理中 0 · 需处理 7');
    expect(screen.getAllByRole('alert').map(e => e.querySelector('h2')?.textContent)).toEqual([
      '图片草稿已过期，请重新导入原图。', '图片识别失败，请重试。', '图片确认失败，请重试。',
      '文件内容不是有效的 PDF，请重新选择。', '文本文档含有二进制内容，请重新选择文本文件。',
      '文档编码无效，请另存为 UTF-8 后重新选择。', '处理失败，可重试',
    ]);
  });

  it('submits a webpage URL with inferred metadata and closes on acceptance [F1][08][09]', async () => {
    const refreshSources = vi.fn(() => new Promise<void>(() => undefined));
    const onClose = vi.fn();
    resetStore({ refreshSources });
    let accept!: (response: Response) => void;
    const fetchSource = vi.fn(() => new Promise<Response>(resolve => { accept = resolve; }));
    vi.stubGlobal('fetch', fetchSource);
    try {
      render(<AddSourceModal open onClose={onClose} />);
      const modes = within(screen.getByRole('group', { name: '添加方式' }));
      expect(modes.getAllByRole('button').map(button => button.textContent)).toEqual(['导入文件', '粘贴文本', '网页链接']);
      expect(modes.getByRole('button', { name: '导入文件', pressed: true })).toBeVisible();
      fireEvent.click(modes.getByRole('button', { name: '网页链接' }));
      const web = within(screen.getByRole('region', { name: '网页链接' }));
      const input = web.getByRole('textbox', { name: '网页链接' });
      expect(input).toBeRequired();
      expect(input).toHaveAttribute('type', 'url');
      expect(within(web.getByRole('group', { name: /^参考时间$/ })).getByRole('button', { name: /^自动$/, pressed: true })).toBeVisible();
      expect(web.queryByRole('button', { name: /时间（/ })).not.toBeInTheDocument();
      expect(web.getByText('更多选项').closest('details')).not.toHaveAttribute('open');
      fireEvent.change(input, { target: { value: 'ftp://example.com/article' } });
      fireEvent.click(web.getByRole('button', { name: '提交' }));
      expect(web.getByRole('alert')).toHaveTextContent('请输入以 http:// 或 https:// 开头的网页链接。');
      expect(fetchSource).not.toHaveBeenCalled();
      fireEvent.change(input, { target: { value: 'https://example.com/article' } });
      fireEvent.click(modes.getByRole('button', { name: '粘贴文本' }));
      expect(input).not.toBeVisible();
      fireEvent.click(modes.getByRole('button', { name: '网页链接' }));
      expect(input).toHaveValue('https://example.com/article');
      fireEvent.click(web.getByRole('button', { name: '提交' }));
      expect(fetchSource).toHaveBeenCalledWith('/api/v1/cases/case-1/sources/url', expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'Idempotency-Key': expect.any(String), 'Content-Type': 'application/json' }),
        body: JSON.stringify({ url: 'https://example.com/article' }),
      }));
      const fetching = web.getByRole('button', { name: '正在抓取网页并提取正文…' });
      expect(fetching.querySelector('.animate-spin')).toBeInTheDocument();
      expect(fetching).toBeDisabled();
      const dialog = screen.getByRole('dialog', { name: '添加信源' });
      expect(within(dialog).getByRole('button', { name: '关闭' })).toBeDisabled();
      fireEvent(dialog, new Event('cancel', { cancelable: true }));
      expect(onClose).not.toHaveBeenCalled();
      await act(async () => accept(Response.json({ source_id: 'src-web' }, { status: 202 })));
      expect(onClose).toHaveBeenCalledOnce();
      expect(refreshSources).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    [422, 'invalid_state', '无法读取该网页的正文。'],
    [409, 'duplicate_source', '该网页正文已作为信源导入。'],
  ] as const)('localizes the URL intake error inline (%i) [F1][08]', async (status, code, message) => {
    const refreshSources = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    resetStore({ refreshSources });
    const fetchSource = vi.fn(async (_url: string, _options: RequestInit) => Response.json({ code, message }, { status }));
    vi.stubGlobal('fetch', fetchSource);
    try {
      render(<AddSourceModal open onClose={onClose} />);
      const now = vi.spyOn(Date, 'now').mockReturnValue(firstSeen);
      fireEvent.click(screen.getByRole('button', { name: '网页链接' }));
      now.mockRestore();
      const web = within(screen.getByRole('region', { name: '网页链接' }));
      fireEvent.change(web.getByRole('textbox', { name: '网页链接' }), { target: { value: 'https://example.com/article' } });
      fireEvent.click(within(web.getByRole('group', { name: /^参考时间$/ })).getByRole('button', { name: /^人工$/ }));
      expect(web.getByRole('button', { name: '时间（Asia/Shanghai）' })).toBeVisible();
      web.getByText('更多选项').closest('details')!.open = true;
      const title = web.getByRole('textbox', { name: '标题' });
      expect(title).toHaveAttribute('placeholder', '留空将自动提取网页标题');
      fireEvent.change(title, { target: { value: '访谈报道' } });
      fireEvent.change(web.getByRole('combobox', { name: '信源等级' }), { target: { value: '2' } });
      fireEvent.change(web.getByLabelText('说话人'), { target: { value: '研究员' } });
      fireEvent.change(web.getByLabelText('备注'), { target: { value: '节选' } });
      fireEvent.click(web.getByRole('button', { name: '提交' }));
      expect(await web.findByRole('alert')).toHaveTextContent(zhCN.errors[code]);
      expect(screen.queryByText(message)).not.toBeInTheDocument();
      expect(JSON.parse(String(fetchSource.mock.calls[0][1].body))).toEqual({
        url: 'https://example.com/article', title: '访谈报道', reference_time_ts: firstSeen,
        reliability_tier: 2, speaker: '研究员', notes: '节选',
      });
      expect(onClose).not.toHaveBeenCalled();
      expect(refreshSources).toHaveBeenCalledTimes(status === 409 ? 1 : 0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    [{ reason: 'url_fetch_failed', upstream_status: 403 }, '该网站拒绝了本次访问（HTTP 403）。'],
    [{ reason: 'url_fetch_failed', upstream_status: '403' }, '网页抓取失败，请重试或改用粘贴文本。'],
    [{ reason: 'blocked_url' }, '该网址的网络地址受限，请提供公开链接或改用粘贴文本。'],
    [{ reason: 'url_extract_empty' }, '未从网页提取到正文，请改用粘贴文本。'],
  ] as const)('shows the URL intake reason inline for %j [F1][08]', async (details, expected) => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      code: 'invalid_state', message: 'server diagnostic', details,
    }, { status: 422 })));
    try {
      render(<AddSourceModal open onClose={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: '网页链接' }));
      const web = within(screen.getByRole('region', { name: '网页链接' }));
      fireEvent.change(web.getByRole('textbox', { name: '网页链接' }), { target: { value: 'https://example.com/article' } });
      fireEvent.click(web.getByRole('button', { name: '提交' }));
      expect(await web.findByRole('alert')).toHaveTextContent(expected);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('groups source and draft progress in the tray and opens the selected item [F1][09]', () => {
    const snapshot = makeSnapshot();
    snapshot.sources[0] = { ...snapshot.sources[0], status: 'extracting', stage: 'embedding', current_chunk: 0, chunk_count: 3 };
    const { drafts: [draft] } = useWorkbenchStore.getState();
    resetStore({ snapshot, drafts: [] });
    render(<>
      <TopBar navigate={vi.fn()} onOpenSettings={vi.fn()} onTogglePreview={vi.fn()} />
      <LeftPanel onJumpToEntity={vi.fn()} onOpenDraft={vi.fn()} />
    </>);
    const badge = screen.getByRole('button', { name: /^导入托盘/ });
    const tray = within(screen.getByTestId('intake-tray'));
    expect(badge).toHaveTextContent('处理中 1');
    expect(badge).not.toHaveTextContent(/上传中 0|需处理 0|已入图 0/);
    expect(badge).toHaveAccessibleName(/上传中 0/);
    expect(tray.getByText('向量化与定位中 1/3')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '文档 1', expanded: false }));
    const source = screen.getByRole('button', { name: '官方年报 T1' });
    expect(source).toHaveAccessibleDescription('向量化与定位中 1/3');
    expect(source.querySelector('.animate-spin')).toBeInTheDocument();
    fireEvent.click(badge);
    fireEvent.click(within(tray.getByText('官方年报').closest('li')!).getByRole('button', { name: '查看信源' }));
    expect(useWorkbenchStore.getState().selectedSourceId).toBe('src-1');

    act(() => useWorkbenchStore.setState({ drafts: [{ ...draft, status: 'transcribing' }] }));
    expect(badge).toHaveTextContent('处理中 2');
    act(() => useWorkbenchStore.setState({ snapshot: makeSnapshot() }));
    expect(badge).toHaveTextContent('处理中 1');
    expect(source).not.toHaveTextContent('向量化与定位中');
    fireEvent.click(screen.getByRole('button', { name: '图片 1', expanded: false }));
    const draftRow = screen.getByRole('button', { name: '图片草稿 #draft-12' });
    expect(draftRow).toHaveAccessibleDescription('识别中');
    expect(draftRow.querySelector('.animate-spin')).toBeInTheDocument();
    fireEvent.click(badge);
    fireEvent.click(tray.getByRole('button', { name: '打开图片复核' }));
    expect(screen.getByRole('dialog', { name: '添加信源' })).toBeVisible();
    expect(screen.getByTestId('draft-status-badge')).toHaveTextContent('识别中');
    act(() => useWorkbenchStore.setState({ drafts: [draft] }));
    expect(badge).toHaveTextContent('需处理 2');
    act(() => useWorkbenchStore.setState({ drafts: [],
      snapshot: { ...snapshot, sources: [makeSnapshot().sources[0]] } }));
    expect(screen.queryByRole('button', { name: /^导入托盘/ })).not.toBeInTheDocument();
  });

  it('shows live chunk stages in source details and the linked import receipt [F1][09]', async () => {
    const snapshot = makeSnapshot();
    const source = { ...snapshot.sources[0], status: 'extracting', stage: 'matching_conflicts', current_chunk: 1, chunk_count: 3 } as const;
    snapshot.sources[0] = source;
    const batch = manifest({ name: '资料', items: [{
      id: 'item-1', paths: ['source.txt'], kind: 'document', title: source.title,
    }] });
    batch.items[0] = { ...batch.items[0], source_id: source.id, status: 'processing' };
    vi.mocked(getSourceImport).mockResolvedValue(batch);
    resetStore({ snapshot });
    render(<>
      <SourceDetailView source={source} snapshot={snapshot} />
      <AddSourceModal open initialImportId={batch.id} onClose={vi.fn()} />
    </>);
    const detail = screen.getByText('比对关系与冲突中 (2/3 块)');
    expect(detail.querySelector('.animate-spin')).toBeInTheDocument();
    const receipt = within(screen.getByRole('dialog', { name: '添加信源' }));
    expect((await receipt.findByText('比对关系与冲突中 2/3')).querySelector('.animate-spin')).toBeInTheDocument();
    act(() => useWorkbenchStore.setState({ snapshot: {
      ...snapshot, sources: [{ ...source, stage: 'publishing', current_chunk: 2 }, ...snapshot.sources.slice(1)],
    } }));
    expect(receipt.getByText('写入图谱中 3/3')).toBeVisible();
  });

  it('opens the receipt retry for a partially transcribed auto-confirm image group [F1]', async () => {
    const draft: ImageDraft = {
      id: 'draft-partial', status: 'awaiting_review', expires_at_ts: firstSeen,
      machine_text: '已识别',
      images: [
        { image_id: 'page-one', description_zh: '', original_text: '已识别', detected_dates: [] },
        { image_id: 'page-two', description_zh: '', original_text: '', detected_dates: [], error: 'provider_timeout' },
      ],
    };
    const batch = manifest({ name: '案卷', items: [{
      id: 'part', paths: ['one.png', 'two.png'], kind: 'image', title: '两页案卷', review: false,
    }] });
    batch.items[0] = { ...batch.items[0], draft_id: draft.id, status: 'partial', error: 'provider_timeout' };
    resetStore({ drafts: [draft], sourceImports: [batch] });
    vi.mocked(getSourceImport).mockResolvedValue(batch);
    vi.mocked(retrySourceImportItem).mockResolvedValue({ ...batch.items[0], status: 'transcribing', error: null });
    const openDraft = vi.fn();
    const openReceipt = vi.fn();
    const tray = render(<IntakeTray caseId="case-1" openReceipt={openReceipt} openDraft={openDraft} openPreview={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /^导入托盘/ }));
    fireEvent.click(screen.getByRole('button', { name: '查看回执' }));
    expect(openReceipt).toHaveBeenCalledExactlyOnceWith(batch.id);
    expect(openDraft).not.toHaveBeenCalled();
    tray.unmount();

    render(<AddSourceModal open initialImportId={batch.id} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '重试' }));
    await waitFor(() => expect(retrySourceImportItem).toHaveBeenCalledExactlyOnceWith('case-1', batch.id, 'part'));
  });

  it.each([false, true])('cancels queued intake and refreshes after a started race (%s) [F1]', async started => {
    const snapshot = makeSnapshot();
    const queued = { ...snapshot.sources[0], status: 'queued', stage: 'queued', current_chunk: 0 } as const;
    snapshot.sources = [queued, { ...queued, id: 'already-claimed', status: 'extracting' }];
    const refreshSources = vi.fn().mockResolvedValue(undefined);
    const refreshSnapshot = vi.fn().mockResolvedValue(undefined);
    const refreshSourceImports = vi.fn().mockResolvedValue(undefined);
    const pushToast = vi.fn();
    resetStore({ snapshot, refreshSources, refreshSourceImports, refreshSnapshot, pushToast,
      refreshDrafts: vi.fn().mockResolvedValue(undefined) });
    if (started) vi.mocked(cancelSource).mockRejectedValueOnce(
      new ApiError(409, 'invalid_state', 'Source has started', { reason: 'source_started' }),
    );
    else vi.mocked(cancelSource).mockResolvedValueOnce({ version: 6 });
    render(<IntakeTray caseId="case-1" openReceipt={vi.fn()} openDraft={vi.fn()} openPreview={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /^导入托盘/ }));
    fireEvent.click(screen.getByRole('button', { name: '取消排队' }));
    await waitFor(() => expect(refreshSources).toHaveBeenCalledOnce());
    expect(refreshSourceImports).toHaveBeenCalledOnce();
    expect(cancelSource).toHaveBeenLastCalledWith('case-1', queued.id);
    if (started) expect(pushToast).toHaveBeenCalledWith({ level: 'error', text: '此信源已开始处理，无法取消排队。' });
    else {
      expect(refreshSnapshot).toHaveBeenCalledWith(true, { targetVersion: 6 });
      expect(pushToast).toHaveBeenCalledWith({ level: 'success', text: '已取消信源排队' });
    }
  });

  it('keeps a canceled item in its receipt without asking the analyst to act [F1][Rule 2A]', async () => {
    const batch = manifest({ name: '已取消批次', items: [{
      id: 'canceled', paths: ['笔录.txt'], kind: 'document', title: '已取消笔录',
    }] });
    batch.items[0] = { ...batch.items[0], status: 'failed', error: 'source_canceled' };
    resetStore({ snapshot: { ...makeSnapshot(), sources: [] }, drafts: [], sourceImports: [batch] });
    vi.mocked(getSourceImport).mockResolvedValue(batch);
    render(<>
      <IntakeTray caseId="case-1" openReceipt={vi.fn()} openDraft={vi.fn()} openPreview={vi.fn()} />
      <AddSourceModal open initialImportId={batch.id} onClose={vi.fn()} />
    </>);
    expect(screen.queryByRole('button', { name: /^导入托盘/ })).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('需处理 0');
    expect(await screen.findByText('该信源的导入已取消。')).toBeVisible();
    expect(screen.queryByRole('button', { name: '重试' })).not.toBeInTheDocument();
  });

  it('preserves pasted text and keyboard tab order when switching input modes [F1][M2]', async () => {
    const submitDocumentOrNote = vi.fn().mockResolvedValue({ source_id: 'source-text' });
    resetStore({ submitDocumentOrNote });
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 5, 15, 6, 31));
    render(<AddSourceModal open onClose={vi.fn()} />);
    now.mockRestore();
    const closeButton = screen.getByRole('button', { name: '关闭' });
    fireEvent.click(screen.getByRole('button', { name: '粘贴文本' }));
    const manual = within(screen.getByRole('region', { name: '粘贴文本' }));
    fireEvent.change(manual.getByLabelText('标题'), { target: { value: '访谈' } });
    fireEvent.change(manual.getByLabelText('正文'), { target: { value: ' 会谈摘录 ' } });
    fireEvent.click(within(manual.getByRole('group', { name: /^参考时间$/ })).getByRole('button', { name: /^人工$/ }));
    fireEvent.click(manual.getByRole('button', { name: '时间（Asia/Shanghai）' }));
    const picker = within(screen.getByRole('dialog', { name: '时间（Asia/Shanghai）' }));
    const minute = picker.getByLabelText('分钟');
    fireEvent.change(minute, { target: { value: '30' } });
    fireEvent.keyDown(minute, { key: 'Enter' });
    expect(submitDocumentOrNote).not.toHaveBeenCalled();
    const more = manual.getByText('更多选项');
    more.closest('details')!.open = true;
    fireEvent.change(manual.getByRole('combobox', { name: '信源等级' }), { target: { value: '2' } });
    fireEvent.change(manual.getByLabelText('说话人'), { target: { value: '研究员' } });
    fireEvent.change(manual.getByLabelText('网址'), { target: { value: 'https://example.com/interview' } });
    fireEvent.change(manual.getByLabelText('备注'), { target: { value: '节选' } });

    fireEvent.click(screen.getByRole('button', { name: '导入文件' }));
    pick([localFile('档案.txt')]);
    expect(screen.queryByRole('region', { name: '粘贴文本' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^提交$/ })).not.toBeInTheDocument();
    expect(closeButton.closest('dialog[open]')).toBeInTheDocument();
    const remove = screen.getByRole('button', { name: '移除 档案.txt' });
    remove.focus();
    fireEvent.click(remove);
    expect(screen.getByRole('button', { name: '选择文件' })).toHaveFocus();

    expect(screen.queryByRole('button', { name: '开始导入' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '粘贴文本' }));
    expect(manual.getByLabelText('标题')).toHaveValue('访谈');
    expect(manual.getByLabelText('正文')).toHaveValue(' 会谈摘录 ');
    expect(manual.getByLabelText('备注')).toHaveValue('节选');
    fireEvent.click(manual.getByRole('button', { name: /^提交$/ }));
    await waitFor(() => expect(submitDocumentOrNote).toHaveBeenCalledWith({
      kind: 'note', title: '访谈', text: '会谈摘录', notes: '节选', speaker: '研究员',
      url: 'https://example.com/interview', reliability_tier: 2, reference_time_ts: Date.UTC(2026, 5, 15, 6, 30),
    }, expect.any(String)));
    expect(createSourceImport).not.toHaveBeenCalled();
  });
});

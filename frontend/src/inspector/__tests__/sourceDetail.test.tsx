import { start, source, evidence, makeRelation, makeSnapshot, setSnapshot, button } from './harness';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { getImageUrl } from '../../api/client';
import type { EvidenceDetail, SourceContentResponse, SourceDeletionPreview } from '../../api/types';
import { useWorkbenchStore } from '../../store/workbenchStore';
import { SourceEditDialog } from '../../panels/SourceEditDialog';
import { RightInspector } from '../RightInspector';

function contentResponse(text: string): SourceContentResponse {
  return {
    source_id: source.id, title: source.title, kind: source.kind, text,
    chunks: [{ index: 0, char_start: 0, char_end: Array.from(text).length, text }],
  };
}

describe('RightInspector v2 [F2][F4][F5][F6]', () => {
  it.each([false, true])('reads and searches full source text on demand (readOnly: %s) [F1][08][09]', async readOnly => {
    const fullText = '原始报告🔎\n\nNVIDIA. 第一段\nnvidia. 第二段';
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(contentResponse(fullText)));
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    useWorkbenchStore.getState().selectSource(source.id);
    render(<RightInspector readOnly={readOnly} />);
    const read = button('阅读原文');
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.click(read);
    const dialog = screen.getByRole('dialog', { name: source.title });
    const reader = within(dialog);
    expect(reader.getByRole('status')).toHaveTextContent('正在读取原文');
    const pane = await reader.findByRole('region', { name: '阅读原文' });
    expect(pane.textContent).toBe(fullText);
    expect(reader.getByText(`${Array.from(fullText).length} 字符 · 1 块`)).toBeVisible();
    expect(reader.getByText('文档')).toBeVisible();
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/v1/cases/case-1/sources/src-1/content',
      expect.objectContaining({ cache: 'no-store', signal: expect.any(AbortSignal) }));

    const search = reader.getByRole('searchbox', { name: '搜索原文' });
    fireEvent.change(search, { target: { value: 'nvidia.' } });
    expect(pane.querySelectorAll('mark')).toHaveLength(2);
    expect(reader.getByText('第 1 处，共 2 处匹配')).toBeVisible();
    fireEvent.click(reader.getByRole('button', { name: '下一处匹配' }));
    expect(reader.getByText('第 2 处，共 2 处匹配')).toBeVisible();
    fireEvent.keyDown(search, { key: 'Enter', shiftKey: true });
    expect(reader.getByText('第 1 处，共 2 处匹配')).toBeVisible();
    fireEvent.change(search, { target: { value: '[' } });
    expect(reader.getByText('没有匹配结果')).toBeVisible();

    fireEvent.click(reader.getByRole('button', { name: '复制原文' }));
    expect(await reader.findByRole('button', { name: '已复制' })).toBeVisible();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(fullText);
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(dialog).not.toBeInTheDocument();
    await waitFor(() => expect(read).toHaveFocus());
  });

  it('locates the cited occurrence using chunk-relative Unicode offsets [F1][F6]', async () => {
    const quote = '检查🔍';
    const fullText = `${quote}\n\n${quote}`;
    const response = contentResponse(fullText);
    const codepoints = Array.from(fullText);
    response.chunks.push({ index: 1, char_start: 5, char_end: codepoints.length, text: quote });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ text: quote }))
      .mockResolvedValueOnce(Response.json(response));
    useWorkbenchStore.getState().selectSource(source.id);
    render(<RightInspector readOnly focusedCitation={{ stepId: 'issuer', sourceTag: {
      tag: 'S1', source_id: source.id, read_version: 3, chunk_index: 1, char_range: [0, 3],
    } }} />);
    const citation = within(screen.getByRole('region', { name: '引用 [S1]' }));
    await citation.findByText(quote, { selector: 'mark' });
    fireEvent.click(citation.getByRole('button', { name: '在原文中查看' }));
    const dialog = within(screen.getByRole('dialog', { name: source.title }));
    const highlight = await dialog.findByText(quote, { selector: 'mark' });
    expect(highlight.previousSibling?.textContent).toBe(`${quote}\n\n`);
    fireEvent.click(dialog.getByRole('button', { name: '关闭' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('retries a failed reader request and aborts it when switching sources [F1]', async () => {
    const second = { ...source, id: 'src-2', title: '第二份资料', kind: 'image' as const };
    setSnapshot(makeSnapshot({ sources: [source, second] }));
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(() => new Promise(() => {}));
    useWorkbenchStore.getState().selectSource(source.id);
    render(<RightInspector />);
    fireEvent.click(button('阅读原文'));
    const dialog = within(screen.getByRole('dialog', { name: source.title }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('加载原文失败');
    fireEvent.click(dialog.getByRole('button', { name: '重试' }));
    expect(dialog.getByRole('status')).toHaveTextContent('正在读取原文');
    const signal = fetch.mock.calls[1][1]?.signal;
    expect(signal?.aborted).toBe(false);
    act(() => useWorkbenchStore.getState().selectSource(second.id));
    expect(signal?.aborted).toBe(true);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(button('阅读原文')).toBeEnabled();
  });

  it('clears the old citation while a new revision loads and when the source disappears [F6]', async () => {
    const snapshot = makeSnapshot();
    const quote = '检查🔍';
    let finish!: (response: Response) => void;
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ text: quote }))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    setSnapshot(snapshot);
    useWorkbenchStore.getState().selectSource(source.id);
    render(<RightInspector focusedCitation={{ stepId: 'issuer', sourceTag: {
      tag: 'S1', source_id: source.id, read_version: snapshot.version, chunk_index: 0, char_range: [7, 10],
    } }} />);
    expect(await screen.findByText(quote, { selector: 'mark' })).toBeVisible();
    act(() => setSnapshot({ ...snapshot, version: snapshot.version + 1 }));
    expect(screen.queryByText(quote)).toBeNull();
    expect(screen.getByText('正在读取原话…')).toBeVisible();
    act(() => setSnapshot({ ...snapshot, sources: [], version: snapshot.version + 2 }));
    await act(async () => finish(Response.json({ text: quote })));
    expect(screen.queryByText(quote)).toBeNull();
    expect(screen.getByText('引用 [S1] · 已删除')).toBeVisible();
  });

  it('keeps source reliability read-only, displays evidence, and opens the original import', () => {
    const onOpenImport = vi.fn();
    useWorkbenchStore.setState({ sourceImports: [{
      id: 'import-1', name: '工商资料', created_at_ts: start, items: [{
        id: 'item-1', kind: 'document', status: 'committed', title: source.title, paths: ['announcements/a.txt'],
        source_id: source.id, reference_time_ts: start, exif_capture_time: null, notes: null, reliability_tier: 1, speaker: null, review: false,
        draft_id: null, error: null,
      }],
    }] });
    useWorkbenchStore.getState().selectSource(source.id);
    render(<RightInspector onOpenImport={onOpenImport} />);
    expect(screen.getByText('T1 权威')).toBeVisible();
    expect(screen.getByText('原始公告')).toBeVisible();
    expect(screen.queryByRole('combobox', { name: '信源等级' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /修改信源|撤销.*评级/ })).not.toBeInTheDocument();
    expect(screen.getAllByText(evidence.excerpt)).toHaveLength(2);
    fireEvent.click(button('打开导入批次'));
    expect(onOpenImport).toHaveBeenCalledExactlyOnceWith('import-1');
  });

  it.each(['failed', 'partial'] as const)('localizes %s intake and resumes from the error card [F1]', async status => {
    const interrupted = { ...source, status, error: 'url_fetch_failed', current_chunk: 1, chunk_count: 2 };
    const resumeSource = vi.fn().mockResolvedValue(null);
    const refresh = vi.fn().mockResolvedValue(undefined);
    useWorkbenchStore.setState({ resumeSource, refreshSources: refresh, refreshSourceImports: refresh, refreshDrafts: refresh });
    if (status === 'partial') useWorkbenchStore.setState({ sourceImports: [{
      id: 'import-1', name: '工商资料', created_at_ts: start, items: [{
        id: 'item-1', kind: 'document', status, title: source.title, paths: ['a.txt'],
        source_id: source.id, reference_time_ts: start, exif_capture_time: null, notes: null, reliability_tier: 1, speaker: null,
        review: false, draft_id: null, error: null,
      }],
    }] });
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}));
    setSnapshot(makeSnapshot({ sources: [interrupted] }));
    useWorkbenchStore.getState().selectSource(source.id);
    const { rerender } = render(<RightInspector />);
    const errorCard = within(screen.getByRole('region', { name: '摄入错误' }));
    expect(errorCard.getByText('网页抓取失败，请重试或改用粘贴文本。')).toBeVisible();
    expect(screen.getByText('1/2 块')).toBeVisible();
    fireEvent.click(errorCard.getByRole('button', { name: '继续摄入' }));
    await waitFor(() => expect(errorCard.getByRole('button', { name: '继续摄入' })).toBeEnabled());
    if (status === 'failed') {
      expect(resumeSource).toHaveBeenCalledExactlyOnceWith(source.id);
      expect(fetch).not.toHaveBeenCalled();
    } else {
      expect(resumeSource).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('/cases/case-1/source-imports/import-1/items/item-1/retry'),
        expect.objectContaining({ method: 'POST' }),
      );
      expect(refresh).toHaveBeenCalledTimes(3);
    }
    rerender(<RightInspector readOnly />);
    expect(errorCard.queryByRole('button', { name: '继续摄入' })).not.toBeInTheDocument();
  });

  it('lists document warnings and omits unknown types and completed progress [F1]', () => {
    setSnapshot(makeSnapshot({ sources: [{ ...source, source_type: 'legacy_code',
      warnings: [{ reason: 'pdf_image_only_pages', pages: [2, 7] }] }] }));
    useWorkbenchStore.getState().selectSource(source.id);
    render(<RightInspector readOnly />);
    const warnings = within(screen.getByRole('region', { name: '摄入警告' }));
    expect(warnings.getByText('PDF 第 2、7 页只有图像，未提取文字。')).toBeVisible();
    expect(screen.queryByText('legacy_code')).not.toBeInTheDocument();
    expect(screen.queryByText('1/1 块')).not.toBeInTheDocument();
  });

  it('cancels an unstarted queued source once and reports success [F1]', async () => {
    const queued = { ...source, status: 'queued', stage: 'queued', current_chunk: 0 } as const;
    const snapshot = makeSnapshot({ sources: [queued] });
    const refreshSnapshot = vi.fn().mockResolvedValue(undefined);
    const refresh = vi.fn().mockResolvedValue(undefined);
    const pushToast = vi.fn();
    useWorkbenchStore.setState({ refreshSnapshot, refreshSources: refresh, refreshSourceImports: refresh, refreshDrafts: refresh, pushToast });
    setSnapshot(snapshot);
    let finish!: (response: Response) => void;
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    useWorkbenchStore.getState().selectSource(source.id);
    render(<RightInspector />);
    const cancel = button('取消排队');
    fireEvent.click(cancel);
    expect(cancel).toBeDisabled();
    fireEvent.click(cancel);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('/cases/case-1/sources/src-1/cancel'),
      expect.objectContaining({ method: 'POST' }),
    );
    await act(async () => finish(Response.json({ version: snapshot.version + 1 })));
    expect(pushToast).toHaveBeenCalledExactlyOnceWith({ level: 'success', text: '已取消信源排队' });
    expect(refreshSnapshot).toHaveBeenCalledExactlyOnceWith(true, { targetVersion: snapshot.version + 1 });
    act(() => setSnapshot({ ...snapshot, sources: [{ ...queued, current_chunk: 1 }] }));
    expect(cancel).not.toBeInTheDocument();
  });

  it('shows synthetic source provenance once and preserves it in related details [F1][F2][09]', () => {
    const syntheticSource = { ...source, id: 'simulated', title: '模拟公告', synthetic: true };
    const syntheticEvidence = {
      ...evidence, id: 'simulated-excerpt', source_id: syntheticSource.id,
      title: syntheticSource.title, excerpt: '示例情节中的公告摘录', synthetic: true,
    };
    const relation = makeRelation({ evidence_count: 2, evidences: [evidence, syntheticEvidence] });
    setSnapshot(makeSnapshot({ sources: [source, syntheticSource], relations: [relation] }));
    useWorkbenchStore.getState().selectSource(syntheticSource.id);
    render(<RightInspector />);

    expect(screen.getByText(syntheticEvidence.excerpt)).toBeVisible();
    const material = screen.getByText('材料性质', { selector: 'dl > dt' });
    expect(screen.getByText('为示例情节制作的模拟材料', { selector: 'dl > dd' })).toBe(material.nextElementSibling);
    expect(screen.queryByText('推演')).not.toBeInTheDocument();

    fireEvent.click(button(relation.statement!));
    const records = within(screen.getByRole('region', { name: '来源记录' }));
    expect(records.getByText('推演')).toBeVisible();

    fireEvent.click(records.getByRole('button', { name: source.title }));
    expect(screen.queryByText('材料性质')).not.toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: '关联关系' })).getByText('推演')).toBeVisible();
  });

  it.each([
    { metadata: 'overlapping', imageIds: ['img-2', 'img-1', 'img-2'], expected: ['img-2', 'img-1'] },
    { metadata: 'incomplete', imageIds: ['img-2'], expected: ['img-2', 'img-1'] },
    { metadata: 'absent', imageIds: undefined, expected: ['img-1'] },
  ])('shows source images once above related excerpts with $metadata metadata [F1][F2][09]', ({ imageIds, expected }) => {
    const base = makeSnapshot();
    const relations = base.relations.map(relation => ({
      ...relation, evidences: [{ ...evidence, id: `e-${relation.id}`, image_id: 'img-1' }],
    }));
    setSnapshot({ ...base, sources: [{ ...source, kind: 'image', image_ids: imageIds }], relations });
    useWorkbenchStore.getState().selectSource(source.id);
    render(<RightInspector readOnly />);

    const related = screen.getByRole('region', { name: '关联关系' });
    expect(within(related).getAllByText(evidence.excerpt)).toHaveLength(2);
    expect(within(related).queryAllByRole('img')).toHaveLength(0);
    const gallery = screen.getByRole('region', { name: '信源图片' });
    expect(screen.getByRole('heading', { name: source.title }).closest('section')).not.toContainElement(gallery);
    expect(screen.getByText('原始公告').compareDocumentPosition(gallery) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(gallery.compareDocumentPosition(related) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(gallery).getAllByRole('img').map(img => img.getAttribute('src')))
      .toEqual(expected.map(id => getImageUrl(base.case.id, id)));
    expect(useWorkbenchStore.getState().loadEvidenceForRelation).not.toHaveBeenCalled();

    fireEvent.click(within(gallery).getAllByRole('button', { name: `查看大图 · ${source.title}` })[0]);
    const dialog = within(screen.getByRole('dialog', { name: source.title }));
    expect(dialog.getByRole('img')).toHaveAttribute('src', getImageUrl(base.case.id, expected[0]));
    fireEvent.click(dialog.getByRole('button', { name: '关闭' }));
    fireEvent.click(within(related).getByRole('button', { name: relations[0].statement! }));
    const records = within(screen.getByRole('region', { name: '来源记录' }));
    expect(records.getByRole('img', { name: source.title })).toHaveAttribute('src', getImageUrl(base.case.id, 'img-1'));
  });

  it('finds source support beyond the snapshot evidence summaries on demand', async () => {
    const uncapped: EvidenceDetail = {
      ...evidence, raw_from_entity: 'ent-a', raw_to_entity: 'ent-b', statement: evidence.excerpt,
      modality: 'stated', asserted_by: null, auto_tags: [], valid_at_ts: start, invalid_at_ts: null,
      chunk: { index: 1, start: 0, end: 20 },
    };
    const relation = makeRelation({ evidence_count: 4, evidences: [
      { ...evidence, id: 'other-1', source_id: 'other-source' },
      { ...evidence, id: 'other-2', source_id: 'other-source' },
      { ...evidence, id: 'other-3', source_id: 'other-source' },
    ] });
    const snapshot = makeSnapshot({ relations: [relation] });
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
      version: snapshot.version, relations: [{ relation_id: relation.id, evidences: [uncapped] }],
    }));
    setSnapshot(snapshot);
    useWorkbenchStore.getState().selectSource(source.id);
    render(<RightInspector readOnly />);
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.queryByText(evidence.excerpt)).not.toBeInTheDocument();
    fireEvent.click(button('查找更多支撑关系'));
    expect(await screen.findByText(evidence.excerpt)).toBeVisible();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('/cases/case-1/relations/evidence-batch'),
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ relation_ids: [relation.id] }) }),
    );
    expect(useWorkbenchStore.getState().loadEvidenceForRelation).not.toHaveBeenCalled();
  });

  it.each([false, true])('rejects evidence from a newer revision (scrubbing: %s) [F1][F3]', async isScrubbing => {
    const relation = makeRelation({ evidence_count: 2 });
    const snapshot = makeSnapshot({ relations: [relation] });
    const refreshSnapshot = vi.fn().mockResolvedValue(undefined);
    useWorkbenchStore.setState({ refreshSnapshot });
    let finish!: (response: Response) => void;
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    setSnapshot(snapshot);
    useWorkbenchStore.getState().selectSource(source.id);
    render(<RightInspector readOnly />);
    fireEvent.click(button('查找更多支撑关系'));
    act(() => useWorkbenchStore.setState({ isScrubbing }));
    await act(async () => finish(Response.json({
      version: snapshot.version + 1, relations: [{ relation_id: relation.id, evidences: [] }],
    })));
    expect(button('重试未加载的证据')).toBeInTheDocument();
    if (isScrubbing) expect(refreshSnapshot).not.toHaveBeenCalled();
    else expect(refreshSnapshot).toHaveBeenCalledExactlyOnceWith(true, { targetVersion: snapshot.version + 1 });
    expect(useWorkbenchStore.getState().evidenceByRelationId).toEqual({});
    expect(screen.getByText(evidence.excerpt)).toBeVisible();
  });

  it('caps source evidence batches at 200, searches past a failed batch, and keeps it retryable [F1]', async () => {
    const support: EvidenceDetail = {
      ...evidence, raw_from_entity: 'ent-a', raw_to_entity: 'ent-b', statement: evidence.excerpt,
      modality: 'stated', asserted_by: null, auto_tags: [], valid_at_ts: start, invalid_at_ts: null,
      chunk: { index: 1, start: 0, end: 20 },
    };
    const relations = Array.from({ length: 201 }, (_, index) => makeRelation({
      id: `r-${index + 1}`, evidence_count: 4,
      evidences: [1, 2, 3].map(n => ({ ...evidence, id: `other-${n}`, source_id: 'other-source' })),
    }));
    const snapshot = makeSnapshot({ relations });
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(Response.json({ version: snapshot.version, relations: [{ relation_id: 'r-201', evidences: [support] }] }));
    setSnapshot(snapshot);
    useWorkbenchStore.getState().selectSource(source.id);
    render(<RightInspector readOnly />);
    const related = within(screen.getByRole('region', { name: '关联关系' }));
    const entities = within(screen.getByRole('region', { name: '涉及实体' }));
    expect(related.getByRole('status')).toHaveTextContent('部分关系的证据尚未加载。');
    expect(related.queryByText('该信源暂无可展示的证据摘录')).not.toBeInTheDocument();
    const searchMore = () => related.getByRole('button', { name: '查找更多支撑关系' });
    fireEvent.click(searchMore());
    await waitFor(() => expect(searchMore()).toBeEnabled());
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({ relation_ids: relations.slice(0, 200).map(relation => relation.id) });
    fireEvent.click(searchMore());
    expect(await related.findByText(evidence.excerpt)).toBeVisible();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({ relation_ids: ['r-201'] });
    expect(related.getByRole('button', { name: '重试未加载的证据' })).toBeEnabled();
    expect(entities.getByText('2 个')).toBeVisible();
    expect(entities.getByRole('button', { name: '张伟' })).toBeVisible();
    expect(entities.getByRole('button', { name: '星辰科技' })).toBeVisible();
    expect(related.getByRole('status')).toHaveTextContent('部分关系的证据尚未加载。');
  });

  it('[F1] shows the source deletion preview revision and samples and passes explicit retention choices', async () => {
    const preview: SourceDeletionPreview = {
      version: 3, can_delete: true, blocked_reason: null, deleted_relation_ids: ['r-1'],
      retained_relation_ids: ['r-2'], retainable_relation_ids: ['r-1'], deleted_entity_ids: ['ent-a'],
      affected_merge_ids: [], affected_review_ids: [],
    };
    const previewSourceDeletion = vi.fn().mockResolvedValue(preview);
    const deleteSource = vi.fn().mockResolvedValue(true);
    useWorkbenchStore.setState({ previewSourceDeletion, deleteSource });
    useWorkbenchStore.getState().selectSource(source.id);
    const onEditSource = vi.fn();
    const { rerender } = render(<RightInspector onEditSource={onEditSource} />);
    expect(screen.queryByRole('button', { name: '永久删除信源' })).not.toBeInTheDocument();
    expect(button('阅读原文')).toHaveClass('vt-insp-btn-subtle');
    const edit = button('编辑信源');
    expect(edit).toHaveClass('vt-btn-icon');
    expect(edit).toHaveAttribute('data-variant', 'ghost');
    expect(edit).toHaveAttribute('data-size', 'sm');
    expect(edit.querySelector('svg.lucide-pencil')).toHaveAttribute('aria-hidden', 'true');
    fireEvent.click(edit);
    expect(onEditSource).toHaveBeenCalledExactlyOnceWith(source.id);
    rerender(<SourceEditDialog caseId="case-1" sourceId={source.id} onClose={vi.fn()} />);

    const editDialog = within(screen.getByRole('dialog', { name: '编辑信源' }));
    fireEvent.click(editDialog.getByRole('button', { name: '永久删除信源' }));
    const deletion = within(screen.getByRole('dialog', { name: /^删除信源/ }));
    const confirm = deletion.getByRole('button', { name: '确认永久删除' });
    expect(confirm).toBeDisabled();
    const retain = await deletion.findByRole('checkbox', { name: '张伟担任星辰科技首席架构师' });
    const impact = within(deletion.getByRole('region', { name: '预计影响' }));
    expect(impact.getByRole('heading', { name: '预计影响 · #3' })).toBeVisible();
    expect(within(impact.getByText('删除关系 1 条')).getByText('张伟担任星辰科技首席架构师')).toBeVisible();
    expect(within(impact.getByText('保留关系 1 条')).getByText('星辰科技与林芳曾有合作')).toBeVisible();
    expect(within(impact.getByText('删除实体 1 个')).getByText('张伟')).toBeVisible();
    expect(retain).not.toBeChecked();
    fireEvent.click(retain);
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.click(confirm);
    await waitFor(() => expect(deleteSource).toHaveBeenCalledExactlyOnceWith('case-1', source.id, 3, ['r-1'], expect.any(Function)));
  });

  it('[F1] requires a fresh deletion preview and clears retention choices after a case revision change', async () => {
    const deleteSource = vi.fn().mockResolvedValue(true);
    const previewSourceDeletion = vi.fn().mockImplementation(async (_case, _id, revision) => ({
      version: revision, can_delete: true, blocked_reason: null, deleted_relation_ids: ['r-1'],
      retained_relation_ids: ['r-2'], retainable_relation_ids: ['r-1'], deleted_entity_ids: [],
      affected_merge_ids: [], affected_review_ids: [],
    }));
    const snapshot = makeSnapshot();
    useWorkbenchStore.setState({ previewSourceDeletion, deleteSource });
    render(<SourceEditDialog caseId="case-1" sourceId={source.id} onClose={vi.fn()} />);
    const editDialog = screen.getByRole('dialog', { name: '编辑信源' });
    const deleteAction = within(editDialog).getByRole('button', { name: '永久删除信源' });
    fireEvent.click(deleteAction);
    const deletionDialog = screen.getByRole('dialog', { name: /^删除信源/ });
    const deletion = within(deletionDialog);
    const retentionChoice = () => deletion.findByRole('checkbox', { name: '张伟担任星辰科技首席架构师' });
    fireEvent.click(await retentionChoice());
    act(() => setSnapshot({ ...snapshot, version: 4 }));
    expect(deletion.getByRole('button', { name: '确认永久删除' })).toBeDisabled();
    expect(deletion.getByRole('alert')).toHaveTextContent('案件版本已更新');
    expect(previewSourceDeletion).toHaveBeenCalledTimes(1);
    fireEvent.click(deletion.getByRole('button', { name: '重新核对' }));
    expect(await retentionChoice()).not.toBeChecked();
    expect(previewSourceDeletion).toHaveBeenLastCalledWith('case-1', source.id, 4, expect.any(AbortSignal));
    fireEvent.click(deletion.getByRole('button', { name: '取消' }));
    expect(deletionDialog).not.toBeInTheDocument();
    expect(editDialog).toBeVisible();
    await waitFor(() => expect(deleteAction).toHaveFocus());
    expect(deleteSource).not.toHaveBeenCalled();
  });
});

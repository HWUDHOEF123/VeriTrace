import { start, end, makeCaseInfo, makeSnapshot, button, proposal } from './harness';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/client';
import { makeEntity, makeReview } from '../../api/__tests__/fixtures';
import { formatTimestamp } from '../../engine/temporal';
import { useWorkbenchStore } from '../../store/workbenchStore';
import { CaseEditDialog } from '../../panels/CaseEditDialog';
import { RightInspector } from '../RightInspector';

describe('RightInspector v2 [F2][F4][F5][F6]', () => {
  it('summarizes current case conditions and expands the brief without editing [R7][F2]', () => {
    const snapshot = makeSnapshot({
      reviews: [makeReview({ id: 'open-conflict' }), proposal(), makeReview({ id: 'closed', status: 'resolved' })],
    });
    snapshot.entities[0] = { ...snapshot.entities[0], hidden: true };
    const brief = '第一行\n第二行\n第三行\n第四行';
    useWorkbenchStore.setState({
      snapshot, brief: { version: 1, text: brief, updated_at_ts: end },
      sourceImports: [
        { id: 'new', name: '最近批次', created_at_ts: end, items: [] },
        { id: 'old', name: '较早批次', created_at_ts: start, items: [] },
      ],
    });
    render(<RightInspector readOnly />);
    const overview = screen.getByRole('heading', { name: snapshot.case.name }).closest('header')!.nextElementSibling;
    expect(overview).toHaveTextContent('待复核 2 条');
    expect(overview).toHaveTextContent('冲突 1');
    expect(overview).toHaveTextContent('已隐藏 1');
    expect(overview).toHaveTextContent(`最近导入 · ${formatTimestamp(end, snapshot.case.timezone)}`);
    const body = screen.getByRole('region', { name: '案件指引' }).querySelector('p');
    expect(body).toHaveClass('vt-detail-clamp-three');
    fireEvent.click(button('展开案件指引'));
    expect(body).not.toHaveClass('vt-detail-clamp-three');
    expect(button('收起案件指引')).toHaveAttribute('aria-expanded', 'true');
  });

  it('stages case name, brief and alias rules and saves one versioned request [F1][F2][M2]', async () => {
    const patchCase = vi.fn().mockResolvedValue({ version: 5 });
    const snapshot = makeSnapshot({
      version: 3,
      entities: [
        makeEntity({ id: 'ent-1', name: '张伟', display_name: '张总' }),
        makeEntity({ id: 'ent-2', name: '东港货场' }),
      ],
      case: makeCaseInfo({
        settings: {
          thinking: { extraction: 'off', classification: 'off', qa_default: 'off' },
          known_aliases: [['张伟', '老张']],
        },
      }),
    });
    useWorkbenchStore.setState({
      snapshot,
      brief: { version: 1, text: '初始案件指引', updated_at_ts: 1700000000000 },
      patchCase,
    });

    const onEditCase = vi.fn();
    const { rerender } = render(<RightInspector onEditCase={onEditCase} />);

    const audit = within(screen.getByRole('region', { name: '近期操作' }));
    expect(audit.getByText('暂无相关记录')).toBeVisible();
    expect(screen.getByRole('heading', { name: snapshot.case.name })).toBeVisible();
    const metadata = screen.getByText('模板', { selector: 'dl > dt' }).closest('dl')!;
    for (const [label, value] of [
      ['模板', snapshot.case.template],
      ['时区', snapshot.case.timezone],
      ['当前时间', formatTimestamp(start, snapshot.case.timezone)],
      ['对象统计', '1 信源 · 2 实体 · 2 关系'],
    ]) {
      const definition = within(metadata).getByText(label, { selector: 'dt' }).nextElementSibling;
      expect(definition?.tagName).toBe('DD');
      expect(definition).toBeVisible();
      expect(definition).toHaveTextContent(value);
    }
    expect(within(screen.getByRole('region', { name: '案件指引' })).getByText('初始案件指引')).toBeVisible();
    const rules = within(screen.getByRole('region', { name: '名称归并' }));
    expect(rules.getByText('1 条规则')).toBeVisible();
    fireEvent.click(rules.getByRole('heading', { name: '名称归并' }));
    expect(rules.getByText('张伟（老张）')).toBeVisible();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /编辑案件指引|添加归并规则|编辑.*归并规则/ })).not.toBeInTheDocument();
    fireEvent.click(button('编辑案件'));
    expect(onEditCase).toHaveBeenCalledTimes(1);
    const onClose = vi.fn();
    rerender(<CaseEditDialog snapshot={snapshot} onClose={onClose} />);

    const dialog = within(screen.getByRole('dialog', { name: '编辑案件' }));
    const box = dialog.getByRole('textbox', { name: '案件指引' });
    const name = dialog.getByRole('textbox', { name: '案件名称' });
    const save = dialog.getByRole('button', { name: '保存' });
    expect(screen.getByRole('dialog').querySelectorAll('form')).toHaveLength(1);
    expect(name).toHaveFocus();
    expect(save).toBeDisabled();
    expect(box).toHaveValue('初始案件指引');
    expect(dialog.queryByRole('button', { name: '重置' })).not.toBeInTheDocument();
    fireEvent.change(name, { target: { value: '  调查进展  ' } });
    fireEvent.change(box, { target: { value: '核查新线索' } });

    const aliasRegion = within(dialog.getByRole('region', { name: '名称归并规则' }));
    expect(aliasRegion.getByText('张伟')).toBeVisible();
    expect(aliasRegion.getByText('老张')).toBeVisible();
    const addRule = aliasRegion.getByRole('button', { name: '添加归并规则' });
    const finish = () => aliasRegion.getByRole('button', { name: '完成' });
    fireEvent.click(addRule);

    const primaryInput = aliasRegion.getByLabelText('主名称（归并目标）');
    const datalistId = primaryInput.getAttribute('list');
    expect(datalistId).toBeTruthy();
    const datalist = document.getElementById(datalistId!)!;
    expect(datalist.querySelector('option[value="张伟"]')).toHaveAttribute('label', '张伟（张总）');
    expect(datalist.querySelector('option[value="东港货场"]')).toBeInTheDocument();

    fireEvent.change(primaryInput, { target: { value: '东港货场' } });
    expect(aliasRegion.getByText('请至少添加 1 个其他称呼')).toBeInTheDocument();
    expect(finish()).toBeDisabled();
    expect(save).toBeDisabled();
    fireEvent.change(primaryInput, { target: { value: '张伟' } });
    expect(aliasRegion.getByText('已存在该主名称的规则，请直接编辑原规则')).toBeInTheDocument();
    expect(finish()).toBeDisabled();

    fireEvent.change(primaryInput, { target: { value: '东港货场' } });
    const aliasInput = () => aliasRegion.getByLabelText('其他称呼');
    fireEvent.change(aliasInput(), { target: { value: '东港站' } });
    expect(fireEvent.keyDown(aliasInput(), { key: 'Enter' })).toBe(false);
    expect(aliasInput()).toHaveValue('');
    expect(aliasRegion.getByText('东港站')).toBeVisible();

    fireEvent.change(aliasInput(), { target: { value: '东港旧站' } });
    fireEvent.click(aliasRegion.getByRole('button', { name: '添加' }));
    expect(aliasRegion.getByText('东港旧站')).toBeVisible();
    fireEvent.click(aliasRegion.getByRole('button', { name: '移除称呼 东港旧站' }));
    expect(aliasRegion.queryByText('东港旧站')).not.toBeInTheDocument();
    fireEvent.change(aliasInput(), { target: { value: '东港站' } });
    fireEvent.click(finish());
    expect(aliasRegion.getByText('东港站')).toBeVisible();

    fireEvent.click(aliasRegion.getByRole('button', { name: '删除「张伟」的归并规则' }));
    expect(aliasRegion.queryByText('张伟')).not.toBeInTheDocument();
    fireEvent.click(aliasRegion.getByRole('button', { name: '编辑「东港货场」的归并规则' }));
    fireEvent.change(aliasInput(), { target: { value: '东港码头' } });
    expect(patchCase).not.toHaveBeenCalled();

    const latest = {
      ...snapshot, version: 4, case: { ...snapshot.case, settings: {
        ...snapshot.case.settings, known_aliases: [['张伟', '老张'], ['林芳', '小林']],
      } },
    };
    rerender(<CaseEditDialog snapshot={latest} onClose={onClose} />);
    expect(dialog.getByRole('status')).toHaveTextContent('案件版本或指引已更新');
    expect(dialog.getByRole('status')).toHaveTextContent('林芳（小林）');
    expect(save).toBeDisabled();
    expect(aliasInput()).toHaveValue('东港码头');
    fireEvent.click(dialog.getByRole('button', { name: '使用最新版本，保留当前编辑' }));

    fireEvent.click(save);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(patchCase).toHaveBeenCalledExactlyOnceWith(snapshot.case.id, {
      version: 4, name: '调查进展', brief: { text: '核查新线索', expected_version: 1 },
      known_aliases: [['林芳', '小林'], ['东港货场', '东港站', '东港码头']],
    });
  });

  it.each(['open', 'finished'] as const)('preserves a deleted alias rule draft (%s) and requires explicit staging as new [F2]', async mode => {
    const snapshot = makeSnapshot();
    const settings = { ...snapshot.case.settings, known_aliases: [['张伟', '老张'], ['林芳', '小林']] };
    const patchCase = vi.fn().mockResolvedValue({ version: 5 });
    useWorkbenchStore.setState({ patchCase });
    const onClose = vi.fn();
    const { rerender } = render(<CaseEditDialog snapshot={{ ...snapshot, case: { ...snapshot.case, settings } }} onClose={onClose} />);
    fireEvent.click(button('编辑「张伟」的归并规则'));
    fireEvent.change(screen.getByLabelText('其他称呼'), { target: { value: '张总' } });
    if (mode === 'finished') fireEvent.click(button('完成'));
    const latest = {
      ...snapshot, version: 4, case: { ...snapshot.case, settings: { ...settings, known_aliases: [['林芳', '小林']] } },
    };
    rerender(<CaseEditDialog snapshot={latest} onClose={onClose} />);
    expect(screen.getByText(/原归并规则已被删除或更名/)).toBeVisible();
    expect(screen.getByText('小林')).toBeVisible();
    fireEvent.click(button('使用最新版本，保留当前编辑'));
    expect(button('保存')).toBeDisabled();
    expect(patchCase).not.toHaveBeenCalled();
    if (mode === 'finished') {
      fireEvent.click(button('编辑「张伟」的归并规则'));
      expect(screen.getByRole('button', { name: '移除称呼 张总' })).toBeVisible();
    } else {
      expect(screen.getByLabelText('其他称呼')).toHaveValue('张总');
    }
    fireEvent.click(button('添加为新规则'));
    expect(patchCase).not.toHaveBeenCalled();
    fireEvent.click(button('保存'));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(patchCase).toHaveBeenCalledExactlyOnceWith(snapshot.case.id, {
      known_aliases: [['林芳', '小林'], ['张伟', '老张', '张总']], version: 4,
    });
  });

  it('locks the case dialog during the request and preserves a rejected draft for retry [F1][08]', async () => {
    let rejectSave!: (reason: ApiError) => void;
    const patchCase = vi.fn()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSave = reject; }))
      .mockResolvedValueOnce({ version: 3, brief: { version: 2, text: '', updated_at_ts: start } });
    useWorkbenchStore.setState({
      patchCase, brief: { version: 1, text: '原指引', updated_at_ts: start },
    });
    const onClose = vi.fn();
    render(<CaseEditDialog snapshot={makeSnapshot()} onClose={onClose} />);
    const dialog = screen.getByRole('dialog');
    const brief = screen.getByRole('textbox', { name: '案件指引' });
    fireEvent.change(brief, { target: { value: '指引草稿' } });
    fireEvent.click(button('保存'));
    expect(brief).toBeDisabled();
    expect(button('取消')).toBeDisabled();
    expect(button('关闭')).toBeDisabled();
    fireEvent.submit(dialog.querySelector('form')!);
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(onClose).not.toHaveBeenCalled();
    expect(patchCase).toHaveBeenCalledExactlyOnceWith('case-1', {
      version: 3, brief: { text: '指引草稿', expected_version: 1 },
    });

    rejectSave(new ApiError(422, 'invalid_request', 'rejected'));
    expect(await screen.findByRole('alert')).toHaveTextContent('未能保存案件，草稿已保留');
    expect(brief).toHaveValue('指引草稿');
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.change(brief, { target: { value: '' } });
    fireEvent.click(button('保存'));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(patchCase).toHaveBeenNthCalledWith(2, 'case-1', { version: 3, brief: { text: '', expected_version: 1 } });
  });
});

import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState, type ComponentProps } from 'react';
import { afterEach, expectTypeOf, test, vi } from 'vitest';
import { Badge, Button, Dialog, EmptyState, IconButton, Kbd, Popover, Section, SegmentedControl, Toast } from '..';
import { createWorkbenchStore, type ToastMessage } from '../../../store/workbenchStore';

afterEach(cleanup);

function renderToasts(...messages: Omit<ToastMessage, 'id'>[]) {
  const useStore = createWorkbenchStore();
  for (const message of messages) useStore.getState().pushToast(message);
  function Notices() {
    return <Toast toasts={useStore(state => state.toasts)} onDismiss={useStore.getState().dismissToast} />;
  }
  render(<Notices />);
}

test('Toast runs the focusable action once and dismisses its own notice', () => {
  const run = vi.fn();
  renderToasts({ level: 'success', text: '已保存', action: { label: '撤销', run } }, { level: 'info', text: '已更新' });
  const button = screen.getByRole('button', { name: '撤销' });
  button.focus();
  expect(button).toHaveFocus();
  fireEvent.click(button);
  expect(run).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('已保存')).not.toBeInTheDocument();
  expect(screen.getByText('已更新')).toBeVisible();
});

test('Toast dismisses plain notices at 4.5 seconds and actionable notices at 10 seconds', () => {
  vi.useFakeTimers();
  try {
    const run = vi.fn();
    renderToasts({ level: 'info', text: '普通提示' }, { level: 'info', text: '可撤销', action: { label: '撤销', run } });
    act(() => vi.advanceTimersByTime(4499));
    expect(screen.getByText('普通提示')).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByText('普通提示')).not.toBeInTheDocument();
    act(() => vi.advanceTimersByTime(5499));
    expect(screen.getByRole('button', { name: '撤销' })).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(run).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

test('Toast has no entrance animation under reduced motion', async () => {
  const media = '(prefers-reduced-motion: reduce)';
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === media, media: query }));
  try {
    const { readFile } = await vi.importActual<{ readFile(path: string, encoding: 'utf8'): Promise<string> }>('node:fs/promises');
    const styles = await readFile('src/styles/components.css', 'utf8');
    render(<style>{styles}</style>);
    renderToasts({ level: 'success', text: '已保存', action: { label: '撤销', run: vi.fn() } });
    const notice = screen.getByRole('status');
    expect(getComputedStyle(notice).display).toBe('flex');
    for (const element of [notice, screen.getByRole('button', { name: '撤销' })]) {
      const style = getComputedStyle(element);
      expect(style.animationName || style.animation || 'none').toBe('none');
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

test('Button uses native button semantics and disabled behavior', () => {
  const onClick = vi.fn();
  const { rerender } = render(<Button variant="primary" size="lg" onClick={onClick}>确认</Button>);
  const button = screen.getByRole('button', { name: '确认' });
  expect(button).toHaveAttribute('type', 'button');
  expect(button).toHaveAttribute('data-variant', 'primary');
  expect(button).toHaveAttribute('data-size', 'lg');
  fireEvent.click(button);
  rerender(<Button disabled onClick={onClick}>确认</Button>);
  expect(button).toBeDisabled();
  fireEvent.click(button);
  expect(onClick).toHaveBeenCalledTimes(1);
});

test('IconButton requires a name and shares it with the tooltip', () => {
  expectTypeOf<ComponentProps<typeof IconButton>>().toExtend<{ label: string }>();
  render(<IconButton label="关闭" disabled><svg aria-hidden="true" /></IconButton>);
  const button = screen.getByRole('button', { name: '关闭' });
  expect(button).toBeDisabled();
  expect(button).toHaveAttribute('aria-label', '关闭');
  expect(button).toHaveAttribute('title', '关闭');
});

test('IconButton keeps its accessible name when the hover text gives more detail', () => {
  render(<IconButton label="高亮引用" title="在画布上高亮引用" />);
  expect(screen.getByRole('button', { name: '高亮引用' })).toHaveAttribute('title', '在画布上高亮引用');
});

const options = [
  { value: 'light', label: '浅色' },
  { value: 'system', label: '跟随系统', disabled: true },
  { value: 'dark', label: '深色' },
] as const;

test('SegmentedControl moves focus and selection with arrows, skipping disabled radios', () => {
  function ThemePicker() {
    const [value, setValue] = useState<(typeof options)[number]['value']>('light');
    return <SegmentedControl label="主题" value={value} options={options} onChange={setValue} />;
  }

  render(<ThemePicker />);
  const group = within(screen.getByRole('radiogroup', { name: '主题' }));
  const light = group.getByRole('radio', { name: '浅色', checked: true });
  const dark = group.getByRole('radio', { name: '深色', checked: false });
  expect(group.getByRole('radio', { name: '跟随系统' })).toBeDisabled();
  expect(light).toHaveAttribute('tabindex', '0');
  expect(dark).toHaveAttribute('tabindex', '-1');
  light.focus();
  expect(fireEvent.keyDown(light, { key: 'ArrowRight' })).toBe(false);
  expect(dark).toHaveFocus();
  expect(dark).toBeChecked();
  expect(dark).toHaveAttribute('tabindex', '0');
  expect(light).toHaveAttribute('tabindex', '-1');
  fireEvent.keyDown(dark, { key: 'ArrowDown' });
  expect(light).toHaveFocus();
  expect(light).toBeChecked();
  fireEvent.keyDown(light, { key: 'ArrowUp' });
  expect(dark).toHaveFocus();
  expect(dark).toBeChecked();
});

test('SegmentedControl exposes a tab stop when the current option is disabled and can disable the group', () => {
  const onChange = vi.fn();
  const { rerender } = render(<SegmentedControl label="主题" value="system" options={options} onChange={onChange} />);
  const light = screen.getByRole('radio', { name: '浅色' });
  expect(light).toHaveAttribute('tabindex', '0');
  rerender(<SegmentedControl label="主题" value="light" options={options} onChange={onChange} disabled />);
  expect(screen.getByRole('radiogroup')).toHaveAttribute('aria-disabled', 'true');
  for (const radio of screen.getAllByRole('radio')) {
    expect(radio).toBeDisabled();
    expect(radio).toHaveAttribute('tabindex', '-1');
  }
  fireEvent.click(light);
  expect(onChange).not.toHaveBeenCalled();
});

test('Dialog handles the native Escape cancel event and returns focus to its trigger', () => {
  function Settings() {
    const [open, setOpen] = useState(false);
    return <>
      <Button onClick={() => setOpen(true)}>打开设置</Button>
      <Dialog title="设置" open={open} onClose={() => setOpen(false)}><Button>确认</Button></Dialog>
    </>;
  }

  render(<Settings />);
  const trigger = screen.getByRole('button', { name: '打开设置' });
  const modal = screen.getByText('设置').closest('dialog')!;
  const showModal = vi.fn(() => {
    modal.open = true;
    within(modal).getByRole('button', { name: '确认' }).focus();
  });
  const close = vi.fn(() => { modal.open = false; });
  Object.assign(modal, { showModal, close });

  trigger.focus();
  fireEvent.click(trigger);
  expect(showModal).toHaveBeenCalledOnce();
  expect(screen.getByRole('dialog', { name: '设置' })).toHaveAttribute('aria-modal', 'true');
  expect(within(modal).getByRole('button', { name: '确认' })).toHaveFocus();
  expect(fireEvent(modal, new Event('cancel', { cancelable: true }))).toBe(false);
  expect(close).toHaveBeenCalledOnce();
  expect(modal.open).toBe(false);
  expect(trigger).toHaveFocus();
});

test.each([false, true])('[11] Dialog follows the controlled state after a native close (accepted: %s)', acceptsClose => {
  const onClose = vi.fn();
  function Settings() {
    const [open, setOpen] = useState(false);
    return <>
      <Button onClick={() => setOpen(true)}>Open settings</Button>
      <Dialog title="Settings" open={open} onClose={() => {
        onClose();
        if (acceptsClose) setOpen(false);
      }}>Content</Dialog>
    </>;
  }
  render(<Settings />);
  const modal = screen.getByText('Settings').closest('dialog')!;
  const showModal = vi.fn(() => { modal.open = true; });
  Object.assign(modal, { showModal, close: () => { modal.open = false; } });
  fireEvent.click(screen.getByRole('button', { name: 'Open settings' }));
  modal.open = false;
  fireEvent(modal, new Event('close'));
  expect(onClose).toHaveBeenCalledOnce();
  expect(modal.open).toBe(!acceptsClose);
  expect(showModal).toHaveBeenCalledTimes(acceptsClose ? 1 : 2);
});

test('Dialog exposes its description when provided', () => {
  render(<Dialog title="删除案件" open={false} onClose={vi.fn()} describedBy="delete-description">
    <p id="delete-description">此操作无法撤销。</p>
  </Dialog>);
  expect(screen.getByText('删除案件').closest('dialog')).toHaveAccessibleDescription('此操作无法撤销。');
});

test('Popover wires a named trigger to its native light-dismiss group', () => {
  render(<Popover label="外观" trigger="调整" disabled><Button>浅色</Button></Popover>);
  const trigger = screen.getByRole('button', { name: '外观' });
  const panel = screen.getByText('浅色').closest('[popover]');
  expect(trigger).toBeDisabled();
  expect(trigger).toHaveAttribute('popovertarget', panel?.id);
  expect(panel).toHaveAttribute('popover', 'auto');
  expect(panel).toHaveAttribute('role', 'group');
  expect(panel).toHaveAttribute('aria-label', '外观');
});

test('Section, EmptyState, Badge and Kbd expose headings, content and native markup', () => {
  render(<Section title="信源">
    <Badge variant="warning" role="status">待复核</Badge>
    <EmptyState title="暂无信源" description="可以导入信源" icon={<svg role="img" aria-label="装饰" />}
      actions={<Button>导入</Button>} />
    <Kbd>Esc</Kbd>
  </Section>);
  const section = screen.getByRole('region', { name: '信源' });
  const content = within(section);
  expect(content.getByRole('heading', { name: '信源' })).toBeVisible();
  expect(content.getByRole('status')).toHaveTextContent('待复核');
  expect(content.getByRole('status')).toHaveAttribute('data-variant', 'warning');
  const empty = content.getByRole('region', { name: '暂无信源', description: '可以导入信源' });
  expect(within(empty).getByRole('button', { name: '导入' })).toBeEnabled();
  expect(within(empty).queryByRole('img')).not.toBeInTheDocument();
  expect(content.getByText('Esc', { selector: 'kbd' })).toBeVisible();
});

test('Section keeps its action available while closed and mounts its lazy body on disclosure', async () => {
  const action = vi.fn();
  render(<Section title="摘录" count={0} tone="accent" collapsible defaultOpen={false} lazy
    action={<Button onClick={action}>添加</Button>}>正文</Section>);
  const region = screen.getByRole('region', { name: '摘录' });
  expect(region).toHaveAttribute('data-tone', 'accent');
  const heading = within(region).getByRole('heading', { name: '摘录', level: 2 });
  expect(within(region).getByText('0')).toBeVisible();
  fireEvent.click(within(region).getByRole('button', { name: '添加' }));
  expect(action).toHaveBeenCalledOnce();
  expect(within(region).queryByText('正文')).not.toBeInTheDocument();
  fireEvent.click(heading.closest('summary')!);
  expect(await within(region).findByText('正文')).toBeVisible();
});

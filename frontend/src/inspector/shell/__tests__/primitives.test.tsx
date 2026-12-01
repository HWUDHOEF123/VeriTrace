import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { AlertStrip } from '../AlertStrip';
import { DetailHeader } from '../DetailHeader';
import { KeyFacts } from '../KeyFacts';

afterEach(cleanup);

test('DetailHeader exposes the title, supporting information and action', () => {
  render(<DetailHeader title="示例实体" subtitle="别名" badges="已隐藏" action={<button>编辑</button>} />);
  expect(screen.getByRole('heading', { level: 2, name: '示例实体' })).toBeVisible();
  expect(screen.getByText('别名')).toBeVisible();
  expect(screen.getByText('已隐藏')).toBeVisible();
  expect(screen.getByRole('button', { name: '编辑' })).toBeEnabled();
});

test('DetailHeader puts the kicker and action in a row above the title [09]', () => {
  render(<DetailHeader kicker="文档" title="示例信源" subtitle="来源说明" badges="已隐藏"
    icon={<svg data-testid="kind-icon" />} action={<button>编辑</button>} />);
  const heading = screen.getByRole('heading', { level: 2, name: '示例信源' });
  const row = heading.parentElement?.previousElementSibling;
  expect(row).toContainElement(screen.getByText('文档'));
  expect(row).toContainElement(screen.getByRole('button', { name: '编辑' }));
  expect(screen.getByTestId('kind-icon').parentElement).toHaveAttribute('aria-hidden', 'true');
  expect(heading.parentElement).toContainElement(screen.getByText('来源说明'));
  expect(heading.parentElement).toContainElement(screen.getByText('已隐藏'));
});

test('AlertStrip announces the message and exposes its contextual action', () => {
  render(<AlertStrip tone="danger" action={<button>复核</button>}>需人工处理</AlertStrip>);
  expect(screen.getByRole('status')).toHaveAttribute('data-tone', 'danger');
  expect(screen.getByText('需人工处理')).toBeVisible();
  expect(screen.getByRole('button', { name: '复核' })).toBeEnabled();
});

test('KeyFacts pairs each term with its value in source order, including zero', () => {
  render(<KeyFacts items={[{ label: '计数', value: 0 }, { label: '来源', value: <button>记录</button> }]} />);
  expect(screen.getAllByRole('term').map(node => node.textContent)).toEqual(['计数', '来源']);
  expect(screen.getAllByRole('definition').map(node => node.textContent)).toEqual(['0', '记录']);
  expect(screen.getByRole('button', { name: '记录' })).toBeEnabled();
});

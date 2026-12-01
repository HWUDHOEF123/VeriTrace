import type { Page } from '@playwright/test';

const navigation = (page: Page) => page.getByRole('group', { name: '检查器导航', exact: true });
export const inspectorBack = (page: Page) => navigation(page).getByRole('button', { name: '后退', exact: true });
export const inspectorForward = (page: Page) => navigation(page).getByRole('button', { name: '前进', exact: true });

import { cleanup } from '@testing-library/react/pure';
import { afterEach, vi } from 'vitest';

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.unstubAllGlobals();
  if (typeof window !== 'undefined') window.localStorage.clear();
});

// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { sanitizeImageFile } from '../imageSanitize';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('[F1][04] re-encodes an oversized PNG at decreasing JPEG quality and then at a smaller dimension', async () => {
  class DecodedImage {
    naturalWidth = 3000;
    naturalHeight = 1500;
    onload?: () => void;
    set src(_url: string) { queueMicrotask(() => this.onload?.()); }
  }
  vi.stubGlobal('Image', DecodedImage);
  const revokeObjectURL = vi.fn();
  vi.stubGlobal('URL', Object.assign(class extends URL {}, {
    createObjectURL: vi.fn(() => 'blob:original'),
    revokeObjectURL,
  }));
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage, fillRect: vi.fn() } as unknown as CanvasRenderingContext2D);
  let attempt = 0;
  const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback, type, _quality) => {
    const size = ++attempt <= 3 ? 1_572_865 : 100;
    callback(new Blob([new Uint8Array(size)], { type }));
  });

  const original = new File(['original bytes'], 'proof.png', { type: 'image/png' });
  const result = await sanitizeImageFile(original);
  expect(toBlob.mock.calls.map(([, type, quality]) => [type, quality])).toEqual([
    ['image/png', 0.92], ['image/jpeg', 0.92], ['image/jpeg', 0.85], ['image/jpeg', 0.85],
  ]);
  expect(drawImage.mock.calls.map(call => call.slice(3))).toEqual([[2048, 1024], [2048, 1024], [2048, 1024], [1600, 800]]);
  expect(result.file).not.toBe(original);
  expect(result.file).toMatchObject({ type: 'image/jpeg', size: 100 });
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:original');
});

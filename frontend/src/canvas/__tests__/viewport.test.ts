import { describe, expect, it } from 'vitest';
import { canvasFitViewport } from '../viewport';
import { computeEdgeGeometry } from '../edgeGeometry';

function makeCanvas(frame: DOMRect, controls: ReadonlyArray<readonly [string, DOMRect]>) {
  const canvas = document.createElement('div');
  canvas.getBoundingClientRect = () => frame;
  for (const [name, box] of controls) {
    const panel = canvas.appendChild(document.createElement('div'));
    panel.className = name;
    panel.getBoundingClientRect = () => box;
  }
  return canvas;
}

describe('[F2][F3] fit around floating controls', () => {
  it.each([
    ['portrait graph', new DOMRect(120, 100, 832, 1650), new DOMRect(8, 410, 370, 202)],
    ['focused endpoints beside an open popup', new DOMRect(-50, 10, 810, 210), new DOMRect(275, 86, 370, 202)],
  ] as const)('keeps the %s visible inside the unobstructed canvas', (_label, bounds, popup) => {
    const frame = new DOMRect(0, 0, 820, 620);
    const toolbar = new DOMRect(8, 10, 316, 42);
    const canvas = makeCanvas(frame, [['vt-canvas-tools', toolbar], ['vt-canvas-popup', popup]]);
    const { x, y, zoom } = canvasFitViewport(canvas, frame, bounds, 0.15, 2.5)!;
    const fitted = new DOMRect(x + bounds.x * zoom, y + bounds.y * zoom, bounds.width * zoom, bounds.height * zoom);
    expect(fitted.left).toBeGreaterThanOrEqual(0);
    expect(fitted.top).toBeGreaterThanOrEqual(0);
    expect(fitted.right).toBeLessThanOrEqual(frame.right);
    expect(fitted.bottom).toBeLessThanOrEqual(frame.bottom);
    for (const obstacle of [toolbar, popup]) {
      expect(fitted.right <= obstacle.left || fitted.left >= obstacle.right ||
        fitted.top >= obstacle.bottom || fitted.bottom <= obstacle.top).toBe(true);
    }
  });

  it('centers oversized bounds in the visible corridor at minimum zoom', () => {
    const frame = new DOMRect(0, 0, 820, 620);
    const canvas = makeCanvas(frame, [['vt-canvas-popup', new DOMRect(8, 185, 500, 250)]]);
    const bounds = new DOMRect(-4300, 180, 6000, 4000);
    const { x, y, zoom } = canvasFitViewport(canvas, frame, bounds, 0.15, 2.5)!;

    expect(zoom).toBe(0.15);
    expect(x + (bounds.x + bounds.width / 2) * zoom).toBeCloseTo((516 + 812) / 2);
    expect(y + (bounds.y + bounds.height / 2) * zoom).toBeCloseTo(310);
  });

  it('uses the broad strip for very wide bounds at minimum zoom', () => {
    const frame = new DOMRect(120, 48, 820, 620);
    const popup = new DOMRect(frame.x + 8, frame.y + 180, 520, 260);
    const canvas = makeCanvas(frame, [['vt-canvas-popup', popup]]);
    const bounds = new DOMRect(-4030, -780, 8000, 200);
    const { x, y, zoom } = canvasFitViewport(canvas, frame, bounds, 0.15, 1.25)!;
    const top = y + bounds.y * zoom;
    const bottom = top + bounds.height * zoom;

    expect(zoom).toBe(0.15);
    expect(x + (bounds.x + bounds.width / 2) * zoom).toBeCloseTo(410);
    expect(bottom <= popup.top - frame.top || top >= popup.bottom - frame.top).toBe(true);
  });

  it('handles a collapsed frame and a frame entirely covered by controls', () => {
    const frame = new DOMRect(0, 0, 300, 160);
    const canvas = makeCanvas(frame, [['vt-canvas-popup', frame]]);
    const bounds = new DOMRect(100, -40, 80, 60);

    expect(canvasFitViewport(canvas, new DOMRect(), bounds, 0.15, 1.25)).toBeNull();
    expect(canvasFitViewport(canvas, frame, bounds, 0.15, 1.25)).toEqual({
      x: -25, y: 92.5, zoom: 1.25,
    });
  });

  it('centers portrait bounds inside the stage above the docked timeline [F2][F3][09]', () => {
    const frame = new DOMRect(100, 48, 1000, 320);
    const canvas = makeCanvas(frame, []);
    const bounds = new DOMRect(150, -200, 170, 900);
    const { x, y, zoom } = canvasFitViewport(canvas, frame, bounds, 0.15, 2.5)!;

    expect(x + (bounds.x + bounds.width / 2) * zoom).toBeCloseTo(frame.width / 2);
    expect(y + bounds.y * zoom).toBeCloseTo(8);
    expect(y + (bounds.y + bounds.height) * zoom).toBeCloseTo(frame.height - 8);
  });

  it('keeps selected relation bounds clear of an open popup and rejects nonfinite bounds', () => {
    const frame = new DOMRect(100, 40, 640, 500);
    const popup = new DOMRect(310, 180, 220, 304);
    const canvas = makeCanvas(frame, [['vt-canvas-popup', popup]]);
    const card = { x: -60, y: 20, width: 180, height: 110 };
    const { bounds } = computeEdgeGeometry(card, card, 'entity', 'entity');
    const selected = new DOMRect(bounds.x, bounds.y, bounds.width, bounds.height);
    const { x, y, zoom } = canvasFitViewport(canvas, frame, selected, 0.15, 1.25)!;
    const projected = new DOMRect(frame.x + x + selected.x * zoom, frame.y + y + selected.y * zoom,
      selected.width * zoom, selected.height * zoom);

    expect(projected.right <= popup.left || projected.left >= popup.right ||
      projected.bottom <= popup.top || projected.top >= popup.bottom).toBe(true);
    expect(canvasFitViewport(canvas, frame, { ...selected.toJSON(), width: Infinity }, 0.15, 1.25)).toBeNull();
  });
});

import type { Rect, XYPosition } from '@xyflow/react';
import type { Port } from './routeScene';
import bindingsUrl from '../../../node_modules/libavoid-js/dist/index.js?url&no-inline';
import wasmUrl from '../../../node_modules/libavoid-js/dist/libavoid.wasm?url&no-inline';

// 0.4.5's types export points at a missing file. Use the subset of the
// browser WebIDL bindings called here, with explicit native ownership.
interface NativeObject { readonly g: number }
interface NativePoint extends NativeObject, XYPosition {}
interface Polygon extends NativeObject {
  size(): number;
  get_ps(index: number): NativePoint;
}
interface Shape extends NativeObject { readonly shape?: never }
interface Pin extends NativeObject { readonly pin?: never }
interface End extends NativeObject { readonly end?: never }
interface Connector extends NativeObject { displayRoute(): Polygon }
interface Router extends NativeObject {
  moveShape(shape: Shape, polygon: Polygon): void;
  deleteShape(shape: Shape): void;
  deleteConnector(connector: Connector): void;
  processTransaction(): boolean;
  setRoutingParameter(parameter: number, value: number): void;
  setRoutingOption(option: number, value: boolean): void;
}

interface Avoid {
  Point: new (x: number, y: number) => NativePoint;
  Rectangle: new (start: NativePoint, end: NativePoint) => Polygon;
  ShapeRef: new (router: Router, bounds: Polygon) => Shape;
  ShapeConnectionPin: new (shape: Shape, id: number, x: number, y: number,
    proportional: boolean, inset: number, direction: number) => Pin;
  ConnEnd: new (shape: Shape, pin: number) => End;
  ConnRef: new (router: Router, source: End, target: End) => Connector;
  Router: new (flags: number) => Router;
  OrthogonalRouting: number;
  ConnDirUp: number;
  ConnDirDown: number;
  ConnDirLeft: number;
  ConnDirRight: number;
  shapeBufferDistance: number;
  idealNudgingDistance: number;
  nudgeOrthogonalSegmentsConnectedToShapes: number;
  performUnifyingNudgingPreprocessingStep: number;
  destroy(object: NativeObject): void;
  getPointer(object: NativeObject): number;
  getClass(object: NativeObject): unknown;
  getCache(binding: unknown): Record<number, NativeObject>;
}

export async function loadAvoid(): Promise<Avoid> {
  const { AvoidLib } = await import(/* @vite-ignore */ bindingsUrl) as {
    AvoidLib: { load(url: string): Promise<void>; getInstance(): Avoid };
  };
  await AvoidLib.load(new URL(wasmUrl, self.location.origin).href);
  return AvoidLib.getInstance();
}

// Router-owned and borrowed handles must not be destroyed by JS. Release their
// Emscripten wrappers so the cache does not grow with every route transaction.
export function forgetBinding(api: Avoid, object: NativeObject) {
  delete api.getCache(api.getClass(object))[api.getPointer(object)];
}

export function withRectangle<T>(api: Avoid, rect: Rect, use: (rectangle: Polygon) => T): T {
  const first = new api.Point(rect.x, rect.y);
  const last = new api.Point(rect.x + rect.width, rect.y + rect.height);
  const rectangle = new api.Rectangle(first, last);
  try {
    return use(rectangle);
  } finally {
    api.destroy(rectangle);
    api.destroy(last);
    api.destroy(first);
  }
}

export function makePin(api: Avoid, shape: Shape, id: number, { side, fraction }: Port): Pin {
  // The upstream binding takes proportional coordinates and an outward direction.
  switch (side) {
    case 'left': return new api.ShapeConnectionPin(shape, id, 0, fraction, true, 0, api.ConnDirLeft);
    case 'right': return new api.ShapeConnectionPin(shape, id, 1, fraction, true, 0, api.ConnDirRight);
    case 'top': return new api.ShapeConnectionPin(shape, id, fraction, 0, true, 0, api.ConnDirUp);
    case 'bottom': return new api.ShapeConnectionPin(shape, id, fraction, 1, true, 0, api.ConnDirDown);
  }
}

export type { Avoid, Connector, Pin, Router, Shape };

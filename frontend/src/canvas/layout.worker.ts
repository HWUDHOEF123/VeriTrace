import type Elk from 'elkjs/lib/elk.bundled';
import elkUrl from 'elkjs/lib/elk.bundled.js?url';
import { computeLayeredLayout } from '../engine/layeredLayout';
import { computeLayout, type LayoutReply, type LayoutRequest } from './layoutRequest';

let elkPromise: Promise<InstanceType<typeof Elk>> | null = null;

function loadElk() {
  elkPromise ??= import(/* @vite-ignore */ elkUrl).then(() => {
    const elk = new (self as typeof self & { ELK: typeof Elk }).ELK();
    // ELK's constructor initializes a bundled dispatcher that replaces this handler.
    self.onmessage = handleLayoutRequest;
    return elk;
  });
  return elkPromise;
}

async function handleLayoutRequest({ data }: MessageEvent<LayoutRequest>) {
  try {
    const positions = data.mode.kind === 'layered'
      ? await computeLayeredLayout(await loadElk(), data.entities, data.relations, data.sizes)
      : computeLayout(data);
    self.postMessage({ positions } satisfies LayoutReply);
  } catch {
    self.postMessage({ failed: true } satisfies LayoutReply);
  }
}

self.onmessage = handleLayoutRequest;

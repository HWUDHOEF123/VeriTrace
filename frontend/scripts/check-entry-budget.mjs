import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { JSDOM } from 'jsdom';

const limit = 200_000;
const dist = pathToFileURL('dist/');
const origin = 'https://veritrace.invalid';
const html = JSDOM.fragment(await readFile(new URL('index.html', dist), 'utf8'));
const entries = new Set();

for (const script of html.querySelectorAll('script[src]')) {
  const url = new URL(script.getAttribute('src'), origin);
  if (url.origin === origin && /\.[cm]?js$/i.test(url.pathname)) entries.add(`.${url.pathname}`);
}

assert(entries.size > 0, 'Expected a JavaScript entry in dist/index.html [10]');
for (const entry of entries) {
  const bytes = gzipSync(await readFile(new URL(entry, dist))).byteLength;
  assert(bytes <= limit, `${entry}: gzip ${bytes} bytes exceeds ${limit} bytes [10]`);
  console.log(`${entry}: gzip ${bytes} / ${limit} bytes [10]`);
}

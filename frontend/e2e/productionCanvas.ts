import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { preview } from 'vite';

export async function serveBuiltCanvas(apiProxy: string) {
  const server = await preview({
    configFile: false,
    build: { outDir: process.env.VT_DIST || join(tmpdir(), 'vt-dist') },
    preview: { host: '127.0.0.1', port: 0, strictPort: true, proxy: { '/api': apiProxy } },
  });
  const address = server.httpServer.address();
  if (!address || typeof address === 'string') {
    await server.close();
    throw new Error('Expected an IPv4 address for the production canvas');
  }
  return { url: `http://127.0.0.1:${address.port}`, close: () => server.close() };
}

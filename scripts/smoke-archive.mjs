// Run with Node after installing the lockfile. Uses Wrangler's Miniflare and
// its real workerd bindings; external network access is disabled by the stub.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions } = createRequire(require.resolve('wrangler/package.json'))('miniflare');
const root = fileURLToPath(new URL('../', import.meta.url));
const small = new Uint8Array([1, 2, 3, 4]);
const large = new Uint8Array(8 * 1024 * 1024 + 3).fill(5);
large[large.length - 1] = 6;
const mf = new Miniflare(convertV4MiniflareOptions({
  modulesRoot: root,
  modules: ['test/helpers/archive-worker.js', 'src/lib/http.js'].map((path) => ({ type: 'ESModule', path: fileURLToPath(new URL(`../${path}`, import.meta.url)) })),
  compatibilityDate: '2026-12-01',
  r2Buckets: { MEDIA: 'archive-fixture' },
  outboundService: (request) => {
    const url = new URL(request.url);
    if (url.hostname !== 'archive-fixture.example') return new Response(null, { status: 403 });
    const headers = { 'Content-Type': 'video/mp4' };
    if (url.pathname === '/fixed.mp4') return new Response(small, { headers: { ...headers, 'Content-Length': String(small.length) } });
    if (url.pathname === '/chunked.mp4') {
      const stream = new ReadableStream({ start(c) { c.enqueue(large.subarray(0, 1024)); c.enqueue(large.subarray(1024)); c.close(); } });
      return new Response(stream, { headers });
    }
    return new Response(null, { status: 404 });
  },
}));
try {
  const bucket = await mf.getR2Bucket('MEDIA');
  for (const [kind, expected] of [['fixed', small], ['chunked', large]]) {
    const response = await mf.dispatchFetch(`http://localhost/${kind}`);
    assert.equal(response.status, 200, response.status === 200 ? undefined : await response.text());
    const asset = await response.json();
    assert.equal(asset.size, expected.length);
    const object = await bucket.get(asset.key);
    assert.equal(object.httpMetadata.contentType, 'video/mp4');
    assert.deepEqual(new Uint8Array(await object.arrayBuffer()), expected);
    console.log(`workerd R2: ${kind} archive read back byte-for-byte (${asset.size} bytes)`);
  }
} finally {
  await mf.dispose();
}

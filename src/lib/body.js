/**
 * Request-body helpers that need a hard byte cap.
 *
 * `readJson` (src/lib/http.js) caps JSON bodies; an upload is raw bytes, so it
 * needs the same guarantee: refuse on the declared Content-Length *and* stop
 * counting while streaming, because a chunked upload declares nothing.
 */

function tooLarge(maxBytes) {
  const err = new Error(`Request body too large (${maxBytes} byte cap)`);
  err.status = 413;
  return err;
}

/**
 * Read a request body into memory, never exceeding `maxBytes`.
 * Throws an Error with `.status = 413` (the Worker maps it to a 413 JSON).
 */
export async function readCappedBody(request, maxBytes) {
  const declared = Number((request.headers && request.headers.get('content-length')) || 0);
  if (declared > maxBytes) throw tooLarge(maxBytes);
  const body = request.body;
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel('body too large'); } catch { /* already gone */ }
        throw tooLarge(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
  return out;
}

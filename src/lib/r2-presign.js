/**
 * SigV4 presigned GET URLs for R2 objects.
 *
 * R2 speaks S3 with region 'auto', so a presigned URL works on the default
 * <account>.r2.cloudflarestorage.com endpoint with no custom domain. Used when
 * an upstream provider has to pull a file from our bucket by URL.
 */

const enc = new TextEncoder();

function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256hex(data) {
  return hex(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? enc.encode(data) : data));
}

async function hmac(keyBytes, data) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', key, typeof data === 'string' ? enc.encode(data) : data);
}

export async function r2PresignGet(env, key, expiresIn = 3600) {
  const accessKey = env.R2_ACCESS_KEY_ID;
  const secret = env.R2_SECRET_ACCESS_KEY;
  const accountId = env.R2_ACCOUNT_ID;
  const bucket = env.R2_BUCKET || 'subq-studio-assets';
  if (!accessKey || !secret || !accountId) {
    throw new Error('R2 API token not configured. Create a read-only token at dash.cloudflare.com → R2 → API Tokens, then set R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY secrets (plus R2_ACCOUNT_ID var).');
  }
  const host = `${accountId}.r2.cloudflarestorage.com`;
  const uriPath = `/${bucket}/` + String(key).split('/').map((s) => encodeURIComponent(s)).join('/');
  const amzDate = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/auto/s3/aws4_request`;
  const qp = new URLSearchParams({
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKey}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expiresIn),
    'X-Amz-SignedHeaders': 'host',
  });
  const canonicalQuery = qp.toString();
  const canonicalReq = ['GET', uriPath, canonicalQuery, `host:${host}`, '', 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256hex(canonicalReq)].join('\n');
  const kDate = await hmac(enc.encode('AWS4' + secret), dateStamp);
  const kRegion = await hmac(kDate, 'auto');
  const kService = await hmac(kRegion, 's3');
  const kSign = await hmac(kService, 'aws4_request');
  const sig = hex(await hmac(kSign, stringToSign));
  return { url: `https://${host}${uriPath}?${canonicalQuery}&X-Amz-Signature=${sig}`, expiresIn };
}

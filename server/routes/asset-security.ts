const ACTIVE_ASSET_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'text/xml',
  'application/xml',
  'application/javascript',
  'text/javascript',
  'text/ecmascript',
  'application/ecmascript',
  'application/x-javascript',
  'application/xslt+xml',
  'text/xsl',
  'application/wasm',
]);

export function assetFileSecurityHeaders(contentType: string): Record<string, string> {
  const media = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (ACTIVE_ASSET_TYPES.has(media)) {
    return {
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    };
  }
  return { 'X-Content-Type-Options': 'nosniff' };
}

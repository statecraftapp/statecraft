// Response headers for the editor, play viewer and canvas.
//
// Two policies per page. The enforced one is small: who may frame the page,
// no plugins, no <base> hijack. The full allow-list goes out as
// Content-Security-Policy-Report-Only (minus frame-ancestors, which browsers
// ignore there). State frames are srcdoc iframes that inherit the page's
// policy, so an enforced allow-list that missed a source would blank design
// systems that load from it.

function wsOrigin(httpOrigin) {
  return httpOrigin.replace(/^http/, 'ws');
}

function join(directives) {
  return directives.map((d) => [...new Set(d.filter(Boolean))].join(' ')).join('; ');
}

/**
 * @param {'editor' | 'canvas' | 'play'} page
 * @param {{ backendUrl: string, backendSiteUrl: string, editorOrigin: string,
 *           canvasOrigin: string, playOrigin?: string | null, localMode?: boolean }} o
 */
export function securityHeaders(page, o) {
  const backend = [o.backendUrl, o.backendSiteUrl];
  const ancestors = page === 'canvas' ? [o.editorOrigin] : ["'none'"];
  const rendersStates = page === 'canvas' || page === 'play';
  const enforced = join([
    ['frame-ancestors', ...ancestors],
    ['object-src', "'none'"],
    ['base-uri', "'self'"],
  ]);
  const full = join([
    ['default-src', "'self'"],
    ['script-src', "'self'", "'unsafe-inline'", "'unsafe-eval'", 'blob:', ...backend, 'https://esm.sh'],
    ['style-src', "'self'", "'unsafe-inline'", 'https:', page === 'canvas' ? o.editorOrigin : null],
    ['font-src', "'self'", 'data:', 'https:', ...backend],
    ['img-src', "'self'", 'data:', 'blob:', 'https:', ...backend],
    ['media-src', "'self'", ...backend],
    [
      'connect-src',
      "'self'",
      ...backend,
      wsOrigin(o.backendUrl),
      'https://esm.sh',
      ...(rendersStates
        ? [
            'https://fonts.googleapis.com',
            'https://fonts.gstatic.com',
            'https://api.fontshare.com',
            'https://cdn.fontshare.com',
          ]
        : []),
      ...(o.localMode && page === 'editor' ? ['ipc:', 'http://ipc.localhost'] : []),
    ],
    ['frame-src', "'self'", page === 'editor' ? o.canvasOrigin : null],
    ['form-action', page === 'editor' ? "'self'" : "'none'"],
    ['base-uri', "'self'"],
    ['worker-src', "'self'", 'blob:', o.backendSiteUrl],
    ['manifest-src', "'self'"],
    ['object-src', "'none'"],
  ]);
  return {
    'Content-Security-Policy': enforced,
    'Content-Security-Policy-Report-Only': full,
    'Referrer-Policy': page === 'editor' ? 'strict-origin-when-cross-origin' : 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  };
}

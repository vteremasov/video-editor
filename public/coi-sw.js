/**
 * Cross-Origin-Embedder-Policy / Cross-Origin-Opener-Policy service worker.
 *
 * GitHub Pages (and most static hosts) cannot send custom response headers,
 * but SharedArrayBuffer — the entire Atomics control plane of this editor —
 * is only exposed to cross-origin-isolated documents. This same-origin
 * service worker re-injects COOP/COEP headers into navigation responses so
 * the app becomes isolated even on Pages (same technique as the public-domain
 * gsob/coi-serviceworker).
 *
 * Registered from index.html only when `window.crossOriginIsolated` is false;
 * after activation the page reloads once so the intercepted navigation
 * carries the headers. On dev/preview (Vite sends the headers) it never runs.
 */

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const { request } = event;
  // Only navigation requests need the isolation headers; every subresource of
  // this app is same-origin and passes through untouched.
  if (request.mode !== 'navigate') return;

  event.respondWith(
    fetch(request).then((response) => {
      // Opaque/redirected responses cannot be rewritten safely.
      if (response.type !== 'basic' && response.type !== 'default') return response;
      const headers = new Headers(response.headers);
      headers.set('Cross-Origin-Opener-Policy', 'same-origin');
      headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }),
  );
});

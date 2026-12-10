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
 * Registered by bootstrap.ts before the editor starts. Existing registrations
 * are checked for updates even after isolation succeeds; fresh static-host
 * visits reload once after activation. Vite dev/preview already send headers.
 */

self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const { request } = event;
  // Dedicated workers also need COEP on their script responses to share memory
  // with the document. Apply the policy to all same-origin resources, not just HTML.
  if (new URL(request.url).origin !== self.location.origin) return;

  event.respondWith(
    fetch(request).then((response) => {
      // Opaque/redirected responses cannot be rewritten safely.
      if (response.type !== 'basic' && response.type !== 'default') return response;
      const headers = new Headers(response.headers);
      headers.set('Cross-Origin-Opener-Policy', 'same-origin');
      headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
      headers.set('Cross-Origin-Resource-Policy', 'same-origin');
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }),
  );
});

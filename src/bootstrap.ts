/** Wait for static-host isolation before loading anything that allocates shared memory. */
const status = document.getElementById('status')!;
const base = new URL(import.meta.env.BASE_URL, location.href);
const retryKey = `ved-isolation-v2:${base.pathname}`;

function waitFor(test: () => boolean, target: EventTarget, event: string, label: string): Promise<void> {
  if (test()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = (): void => {
      if (!test()) return;
      clearTimeout(timeout); target.removeEventListener(event, finish); resolve();
    };
    const timeout = setTimeout(() => { target.removeEventListener(event, finish); reject(new Error(label)); }, 15000);
    target.addEventListener(event, finish);
    finish();
  });
}

async function boot(): Promise<void> {
  if (!crossOriginIsolated || navigator.serviceWorker?.controller) {
    if (!isSecureContext || !('serviceWorker' in navigator)) {
      throw new Error('Open this editor over HTTPS or localhost in a browser with service workers enabled.');
    }
    status.textContent = 'Preparing the editor for this browser…';
    const registration = await navigator.serviceWorker.register(new URL('coi-sw.js', base), {
      scope: base.pathname, updateViaCache: 'none',
    });
    const pending = registration.installing ?? registration.waiting;
    if (pending) await waitFor(() => pending.state === 'activated', pending, 'statechange', 'The browser could not activate the editor service worker.');
    await navigator.serviceWorker.ready;
    await waitFor(() => !!navigator.serviceWorker.controller && navigator.serviceWorker.controller === registration.active,
      navigator.serviceWorker, 'controllerchange', 'The editor service worker could not take control of this page.');
    if (!crossOriginIsolated) {
      if (sessionStorage.getItem(retryKey)) {
        throw new Error('Browser isolation is still unavailable. Allow site storage and service workers, then retry.');
      }
      sessionStorage.setItem(retryKey, '1');
      location.reload();
      return;
    }
  }
  sessionStorage.removeItem(retryKey);
  await import('./main');
}

void boot().catch((error: unknown) => {
  status.textContent = `Unable to start: ${error instanceof Error ? error.message : String(error)} `;
  const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = 'Retry';
  retry.onclick = () => { sessionStorage.removeItem(retryKey); location.reload(); };
  status.append(retry);
});

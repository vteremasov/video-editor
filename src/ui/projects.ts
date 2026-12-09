import type { EditorStore, EditorSnapshot } from './store';

export function setupProjects(store: EditorStore, reindex: (fileId: string, file: File) => Promise<void>, pause: () => void): void {
  const worker = new Worker(new URL('../workers/project.worker.ts', import.meta.url), { type: 'module' });
  let seq = 0;
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  function call<T>(action: string, payload: object = {}): Promise<T> {
    return new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); worker.postMessage({ id, action, ...payload }); });
  }
  worker.onmessage = ({ data }) => {
    const request = pending.get(data.id); if (!request) return; pending.delete(data.id);
    if (data.error) request.reject(new Error(data.error)); else request.resolve(data.result);
  };
  worker.onerror = () => { for (const request of pending.values()) request.reject(new Error('Project storage worker stopped. Save your project and reload.')); pending.clear(); };
  const status = document.getElementById('save-status')!;
  new MutationObserver(() => { status.title = status.textContent ?? ''; }).observe(status, { childList: true, subtree: true, characterData: true });
  const notice = document.getElementById('recovery-notice')!;
  let recoveryPending = true, restoring = false, timer = 0, revision = 0;
  async function autosave(): Promise<void> {
    if (recoveryPending || restoring) return;
    const savedRevision = revision;
    status.textContent = 'Saving…';
    try {
      await call('save', { snapshot: store.snapshot() });
      if (savedRevision === revision) status.textContent = 'Saved on this device';
    } catch (error) { status.textContent = `Autosave unavailable — use Save project. ${String(error)}`; }
  }
  store.onChange((kind) => {
    if (kind === 'selection' || restoring) return;
    revision++; status.textContent = 'Unsaved changes'; clearTimeout(timer);
    timer = window.setTimeout(() => { void autosave(); }, 500);
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) { clearTimeout(timer); void autosave(); } });
  window.addEventListener('beforeunload', (event) => {
    if (status.textContent === 'Unsaved changes' || status.textContent === 'Saving…') { event.preventDefault(); event.returnValue = ''; }
  });
  async function restore(snapshot: EditorSnapshot): Promise<void> {
    restoring = true; pause(); document.body.classList.add('project-loading');
    status.textContent = 'Restoring media…';
    try {
      for (const source of snapshot.sources) {
        if (!source.originalFile) throw new Error(`Missing media: ${source.name}`);
        await reindex(source.fileId, source.originalFile);
      }
      store.restore(snapshot, true); recoveryPending = false; notice.hidden = true; document.body.classList.remove('recovery-pending');
      status.textContent = 'Project restored';
    } finally { restoring = false; document.body.classList.remove('project-loading'); }
    await autosave();
  }
  void call<EditorSnapshot | undefined>('recover').then((snapshot) => {
    if (!snapshot?.sources.length) { recoveryPending = false; status.textContent = 'Autosave ready'; return; }
    notice.hidden = false; document.body.classList.add('recovery-pending');
    document.getElementById('recover-btn')!.onclick = () => { void restore(snapshot).catch((err) => { status.textContent = `Recovery failed: ${String(err)}`; }); };
    document.getElementById('discard-recovery')!.onclick = () => { void call('discard').then(() => { recoveryPending = false; notice.hidden = true; document.body.classList.remove('recovery-pending'); void autosave(); }); };
  }).catch((error) => { recoveryPending = false; status.textContent = `Recovery unavailable: ${String(error)}`; });
  document.getElementById('save-project')!.addEventListener('click', () => {
    void (async () => {
      try {
        const blob = await call<Blob>('pack', { snapshot: store.snapshot() });
        const url = URL.createObjectURL(blob), anchor = document.createElement('a');
        anchor.href = url; anchor.download = 'project.ved'; anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        status.textContent = 'Project downloaded with original media';
      } catch (error) { status.textContent = `Save failed: ${String(error)}`; }
    })();
  });
  document.getElementById('load-project')!.addEventListener('click', () => {
    const input = document.createElement('input'); input.type = 'file'; input.accept = '.ved';
    input.onchange = () => {
      if (!input.files?.[0]) return;
      void call<EditorSnapshot>('unpack', { file: input.files[0] }).then(restore).catch((error) => { status.textContent = `Open failed: ${String(error)}`; });
    };
    input.click();
  });
}

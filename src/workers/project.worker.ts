import { packProject, unpackProject, validateProject } from '../shared/project';
import type { EditorSnapshot } from '../ui/store';
import { workerScope as scope } from '../shared/worker-env';
const database = new Promise<IDBDatabase>((resolve, reject) => {
  const request = indexedDB.open('ved-projects', 1);
  request.onupgradeneeded = () => request.result.createObjectStore('recovery');
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
async function recovery(action: 'get' | 'put' | 'delete', value?: EditorSnapshot): Promise<unknown> {
  const db = await database;
  return new Promise((resolve, reject) => {
    const transaction = db.transaction('recovery', action === 'get' ? 'readonly' : 'readwrite');
    const store = transaction.objectStore('recovery');
    const request = action === 'get' ? store.get('latest') : action === 'delete' ? store.delete('latest') : store.put(value, 'latest');
    transaction.oncomplete = () => resolve(request.result);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error ?? new Error('Autosave was interrupted'));
  });
}
// Keep writes ordered so the newest edit is always the recovery snapshot.
let queue = Promise.resolve();
scope.onmessage = (event: MessageEvent<{ id: number; action: string; snapshot?: EditorSnapshot; file?: File }>) => {
  const message = event.data;
  queue = queue.then(async () => {
    try {
      let result: unknown;
      if (message.action === 'save') { validateProject(message.snapshot!); result = await recovery('put', message.snapshot); }
      else if (message.action === 'recover') result = await recovery('get');
      else if (message.action === 'discard') result = await recovery('delete');
      else if (message.action === 'pack') result = packProject(message.snapshot!);
      else if (message.action === 'unpack') result = await unpackProject(message.file!);
      else throw new Error('Unknown project action');
      scope.postMessage({ id: message.id, result });
    } catch (error) { scope.postMessage({ id: message.id, error: error instanceof Error ? error.message : String(error) }); }
  });
};

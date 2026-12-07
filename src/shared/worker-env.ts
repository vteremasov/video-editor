/**
 * Minimal typing for the dedicated-worker global scope.
 *
 * TS 5.9's `lib.dom.d.ts` no longer ships `DedicatedWorkerGlobalScope`, and
 * combining `lib.dom` + `lib.webworker` produces hundreds of duplicate
 * identifier errors (TS6200). Rather than fight the lib matrix, we declare
 * exactly the surface this project uses and cast `globalThis` once per worker.
 * At runtime in Chrome, `requestAnimationFrame`/`postMessage`/`close` are all
 * genuine WorkerGlobalScope members (WindowOrWorkerGlobalScope mixin).
 */

export interface WorkerScope {
  onmessage: ((this: WorkerScope, ev: MessageEvent) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
  close(): void;
  requestAnimationFrame(callback: FrameRequestCallback): number;
  cancelAnimationFrame(handle: number): void;
}

export const workerScope = globalThis as unknown as WorkerScope;

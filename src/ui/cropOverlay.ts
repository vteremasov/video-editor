/**
 * CropOverlay — draggable output-viewport crop handles over the stage canvas
 * (spec §2.1 "viewport crop handles", §3 "output viewport crop").
 *
 * The rect is stored normalized (0..1, top-left origin) in the editor store;
 * the compositor applies it as a projection remap of the final pass. Drag the
 * body to move, corners to resize, double-click to reset. The area outside
 * the crop is dimmed with a giant box-shadow so the framing is visible.
 */

import type { EditorStore } from './store';
import type { OutputCrop } from '../shared/editor-state';

type HandleId = 'move' | 'nw' | 'ne' | 'sw' | 'se';

const MIN_SIZE = 0.05;

interface DragState {
  handle: HandleId;
  startX: number;
  startY: number;
  orig: OutputCrop;
}

export class CropOverlay {
  private rectEl: HTMLDivElement;
  private handles: HTMLDivElement[] = [];
  private drag: DragState | null = null;

  constructor(private root: HTMLElement, private store: EditorStore) {
    // root = #stage-wrap (position: relative)
    this.rectEl = document.createElement('div');
    this.rectEl.className = 'crop-rect';
    this.rectEl.title = 'Output viewport crop — drag to move, corners to resize, double-click to reset';

    for (const h of ['nw', 'ne', 'sw', 'se'] as const) {
      const handle = document.createElement('div');
      handle.className = `crop-handle ${h}`;
      handle.dataset.handle = h;
      this.rectEl.appendChild(handle);
      this.handles.push(handle);
    }

    root.appendChild(this.rectEl);

    this.rectEl.addEventListener('pointerdown', (e: PointerEvent) => this.onDown(e));
    window.addEventListener('pointermove', (e: PointerEvent) => this.onMove(e));
    window.addEventListener('pointerup', () => { this.drag = null; });
    this.rectEl.addEventListener('dblclick', () => {
      this.store.setOutputCrop({ x: 0, y: 0, w: 1, h: 1 });
    });

    store.onChange(() => this.refresh());
    this.refresh();
  }

  private onDown(e: PointerEvent): void {
    const target = e.target as HTMLElement;
    const handle = (target.closest('.crop-handle') as HTMLElement | null)?.dataset.handle as HandleId | undefined;
    this.drag = {
      handle: handle ?? 'move',
      startX: e.clientX,
      startY: e.clientY,
      orig: { ...this.store.outputCrop },
    };
    e.preventDefault();
    e.stopPropagation(); // don't start timeline/selection drags
  }

  private onMove(e: PointerEvent): void {
    const d = this.drag;
    if (!d) return;
    const rect = this.root.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return;
    const dx = (e.clientX - d.startX) / rect.width;
    const dy = (e.clientY - d.startY) / rect.height;
    const o = d.orig;

    let next: OutputCrop = { ...o };
    switch (d.handle) {
      case 'move':
        next.x = clamp01(o.x + dx, 0, 1 - o.w);
        next.y = clamp01(o.y + dy, 0, 1 - o.h);
        break;
      case 'nw':
        next.x = clamp01(o.x + dx, 0, o.x + o.w - MIN_SIZE);
        next.y = clamp01(o.y + dy, 0, o.y + o.h - MIN_SIZE);
        next.w = o.x + o.w - next.x;
        next.h = o.y + o.h - next.y;
        break;
      case 'ne':
        next.y = clamp01(o.y + dy, 0, o.y + o.h - MIN_SIZE);
        next.w = clamp01(o.x + o.w + dx, o.x + MIN_SIZE, 1) - o.x;
        next.h = o.y + o.h - next.y;
        break;
      case 'sw':
        next.x = clamp01(o.x + dx, 0, o.x + o.w - MIN_SIZE);
        next.w = o.x + o.w - next.x;
        next.h = clamp01(o.y + o.h + dy, o.y + MIN_SIZE, 1) - o.y;
        break;
      case 'se':
        next.w = clamp01(o.x + o.w + dx, o.x + MIN_SIZE, 1) - o.x;
        next.h = clamp01(o.y + o.h + dy, o.y + MIN_SIZE, 1) - o.y;
        break;
    }
    this.store.setOutputCrop(next);
  }

  refresh(): void {
    const c = this.store.outputCrop;
    const full = c.x <= 0.0001 && c.y <= 0.0001 && c.w >= 0.9999 && c.h >= 0.9999;
    // Selected clips show their own transform handles; do not confuse them with output-crop handles.
    const selectedVideo = this.store.clipById(this.store.selectedClipId)?.kind === 'video';
    this.rectEl.style.display = full || selectedVideo ? 'none' : 'block';
    this.rectEl.style.left = `${c.x * 100}%`;
    this.rectEl.style.top = `${c.y * 100}%`;
    this.rectEl.style.width = `${c.w * 100}%`;
    this.rectEl.style.height = `${c.h * 100}%`;
  }
}

function clamp01(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

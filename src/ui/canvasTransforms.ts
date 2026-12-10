import type { ClipModel } from '../shared/editor-state';
import type { EditorStore } from './store';

interface Geometry { cx: number; cy: number; width: number; height: number; angle: number }
interface Drag {
  id: string; mode: 'move' | 'scale' | 'rotate'; original: ClipModel; geometry: Geometry;
  start: { x: number; y: number }; corner: { x: number; y: number };
}

/** Canvas interactions use the same scene coordinates as the compositor, including output crop. */
export class CanvasTransforms {
  private outline = document.createElement('div');
  private toolbar = document.createElement('div');
  private drag: Drag | null = null;
  private lastSignature = '';

  constructor(private root: HTMLElement, private store: EditorStore, private getTime: () => number) {
    this.outline.className = 'transform-outline'; this.outline.hidden = true;
    for (const [name, x, y] of [['nw', -1, -1], ['ne', 1, -1], ['sw', -1, 1], ['se', 1, 1]] as const) {
      const handle = document.createElement('button'); handle.type = 'button';
      handle.className = `transform-handle ${name}`; handle.dataset.mode = 'scale';
      handle.dataset.x = String(x); handle.dataset.y = String(y);
      handle.setAttribute('aria-label', `Resize clip from ${name} corner`);
      handle.title = 'Drag to resize proportionally'; this.outline.append(handle);
    }
    const rotation = document.createElement('button'); rotation.type = 'button';
    rotation.className = 'transform-rotation'; rotation.dataset.mode = 'rotate';
    rotation.setAttribute('aria-label', 'Rotate clip'); rotation.title = 'Drag to rotate · Shift snaps to 15°'; rotation.textContent = '↻';
    this.outline.append(rotation);
    this.toolbar.className = 'canvas-transform-toolbar'; this.toolbar.hidden = true;
    const hint = document.createElement('span'); hint.textContent = 'Drag to move · Corners to resize · ↻ to rotate';
    const reset = document.createElement('button'); reset.type = 'button'; reset.textContent = 'Reset transform';
    reset.addEventListener('click', () => {
      const clip = this.store.clipById(this.store.selectedClipId); if (!clip) return;
      const source = this.store.sources.get(clip.sourceId)?.tracks.find((t) => t.trackIdx === clip.sourceTrackIdx);
      this.store.updateClip(clip.id, { x: 0, y: 0, scale: 1, rotationDeg: source?.rotationDeg ?? 0 });
    });
    this.toolbar.append(hint, reset); root.append(this.outline, this.toolbar);
    root.tabIndex = 0;
    root.setAttribute('aria-label', 'Preview canvas. Click media to select and transform it.');
    root.addEventListener('pointerdown', (event) => this.onDown(event), true);
    root.addEventListener('pointermove', (event) => this.onMove(event));
    root.addEventListener('pointerup', (event) => this.finish(event));
    root.addEventListener('pointercancel', (event) => this.finish(event));
    root.addEventListener('lostpointercapture', () => { if (this.drag) { this.drag = null; this.store.endEdit(); } });
    store.onChange(() => this.update());
    new ResizeObserver(() => this.update()).observe(root);
  }
  private geometry(clip: ClipModel): Geometry | null {
    const source = this.store.sources.get(clip.sourceId)?.tracks.find((t) => t.trackIdx === clip.sourceTrackIdx);
    if (!source?.width || !source.height) return null;
    const width = this.root.clientWidth, height = this.root.clientHeight;
    const angle = clip.rotationDeg * Math.PI / 180;
    const boundW = Math.abs(Math.cos(angle)) * source.width + Math.abs(Math.sin(angle)) * source.height;
    const boundH = Math.abs(Math.sin(angle)) * source.width + Math.abs(Math.cos(angle)) * source.height;
    const fit = Math.min(width / boundW, height / boundH) * clip.scale;
    return { cx: width * (.5 + clip.x / 2), cy: height * (.5 + clip.y / 2), width: source.width * fit, height: source.height * fit, angle };
  }
  private point(event: PointerEvent): { x: number; y: number } {
    const rect = this.root.getBoundingClientRect(), crop = this.store.outputCrop;
    return { x: crop.x * this.root.clientWidth + (event.clientX - rect.left - this.root.clientLeft) * crop.w,
      y: crop.y * this.root.clientHeight + (event.clientY - rect.top - this.root.clientTop) * crop.h };
  }
  private active(clip: ClipModel): boolean {
    return clip.kind === 'video' && this.getTime() >= clip.timelineStart && this.getTime() < this.store.clipEndSec(clip);
  }
  private onDown(event: PointerEvent): void {
    if (event.button !== 0 || (event.target as HTMLElement).closest('#empty-stage, .canvas-transform-toolbar, .crop-handle')) return;
    const handle = (event.target as HTMLElement).closest<HTMLElement>('[data-mode]');
    let clip = handle ? this.store.clipById(this.store.selectedClipId) : undefined;
    const point = this.point(event);
    if (!handle) {
      const ordered = this.store.clips.filter((c) => this.active(c) && c.opacity > 0)
        .sort((a, b) => (this.store.trackById(b.trackId)?.z ?? 0) - (this.store.trackById(a.trackId)?.z ?? 0) || b.timelineStart - a.timelineStart || this.store.clips.indexOf(b) - this.store.clips.indexOf(a));
      clip = ordered.find((candidate) => {
        const g = this.geometry(candidate); if (!g) return false;
        const dx = point.x - g.cx, dy = point.y - g.cy;
        const x = dx * Math.cos(g.angle) + dy * Math.sin(g.angle);
        const y = -dx * Math.sin(g.angle) + dy * Math.cos(g.angle);
        return Math.abs(x) <= g.width / 2 && Math.abs(y) <= g.height / 2;
      });
    }
    this.store.select(clip?.id ?? null);
    if (!clip || !this.active(clip)) return;
    const geometry = this.geometry(clip); if (!geometry) return;
    this.root.focus({ preventScroll: true });
    this.store.beginEdit();
    this.drag = { id: clip.id, mode: handle?.dataset.mode as Drag['mode'] ?? 'move', original: structuredClone(clip), geometry, start: point,
      corner: { x: Number(handle?.dataset.x ?? 1), y: Number(handle?.dataset.y ?? 1) } };
    this.root.setPointerCapture(event.pointerId); event.preventDefault(); event.stopPropagation();
  }
  private onMove(event: PointerEvent): void {
    const drag = this.drag; if (!drag) return;
    const point = this.point(event), g = drag.geometry, original = drag.original;
    if (drag.mode === 'move') {
      this.store.updateClip(drag.id, { x: original.x + 2 * (point.x - drag.start.x) / this.root.clientWidth,
        y: original.y + 2 * (point.y - drag.start.y) / this.root.clientHeight });
    } else if (drag.mode === 'scale') {
      const vx = Math.cos(g.angle) * drag.corner.x * g.width - Math.sin(g.angle) * drag.corner.y * g.height;
      const vy = Math.sin(g.angle) * drag.corner.x * g.width + Math.cos(g.angle) * drag.corner.y * g.height;
      const ax = g.cx - vx / 2, ay = g.cy - vy / 2;
      const raw = ((vx + point.x - drag.start.x) * vx + (vy + point.y - drag.start.y) * vy) / (vx * vx + vy * vy);
      const factor = Math.min(4 / original.scale, Math.max(.1 / original.scale, raw));
      this.store.updateClip(drag.id, { scale: original.scale * factor,
        x: 2 * (ax + vx * factor / 2) / this.root.clientWidth - 1,
        y: 2 * (ay + vy * factor / 2) / this.root.clientHeight - 1 });
    } else {
      const delta = Math.atan2(point.y - g.cy, point.x - g.cx) - Math.atan2(drag.start.y - g.cy, drag.start.x - g.cx);
      let degrees = original.rotationDeg + delta * 180 / Math.PI;
      if (event.shiftKey) degrees = Math.round(degrees / 15) * 15;
      degrees = ((degrees + 180) % 360 + 360) % 360 - 180;
      this.store.updateClip(drag.id, { rotationDeg: degrees });
    }
  }
  private finish(event: PointerEvent): void {
    if (!this.drag) return;
    this.drag = null;
    if (this.root.hasPointerCapture(event.pointerId)) this.root.releasePointerCapture(event.pointerId);
    this.store.endEdit();
  }
  update(): void {
    const clip = this.store.clipById(this.store.selectedClipId);
    const visible = !!clip && this.active(clip);
    this.outline.hidden = !visible; this.toolbar.hidden = !visible;
    if (!visible || !clip) return;
    const g = this.geometry(clip); if (!g) return;
    const crop = this.store.outputCrop;
    const signature = JSON.stringify([g, crop]); if (signature === this.lastSignature) return;
    this.lastSignature = signature;
    const cx = (g.cx - crop.x * this.root.clientWidth) / crop.w;
    const cy = (g.cy - crop.y * this.root.clientHeight) / crop.h;
    this.outline.style.width = `${g.width}px`; this.outline.style.height = `${g.height}px`;
    this.outline.style.transform = `translate(${cx}px, ${cy}px) matrix(${Math.cos(g.angle) / crop.w}, ${Math.sin(g.angle) / crop.h}, ${-Math.sin(g.angle) / crop.w}, ${Math.cos(g.angle) / crop.h}, 0, 0) translate(-50%, -50%)`;
  }
}

/**
 * TimelineView — DOM timeline: ruler, track lanes, clip blocks, playhead.
 *
 * Interaction model (all pointer-event based, Main Thread only):
 *   - drag clip body      → move in time / across matching-kind tracks
 *   - drag edge handles   → trim in/out points (ripple on left edge)
 *   - double-click clip   → split at playhead
 *   - drag ruler/head     → scrub (SAB Latest-Wins absorbs the event flood)
 *   - click lane bg       → deselect
 *
 * Rendering policy: full DOM rebuild on structural changes (cheap for editor
 * scale), direct style mutation during drags, and an `interacting` guard that
 * suppresses rebuilds while a slider/drag is live so focus and momentum survive.
 */

import type { EditorStore } from './store';
import type { ClipModel, TrackModel } from '../shared/editor-state';

export interface TimelineHooks {
  /** Scrub → main writes the SAB seek target (Atomics, latest-wins). */
  onSeek(tSec: number): void;
  /** Current playhead in seconds (read from the SAB by main). */
  getPlayhead(): number;
}

const LANE_H = 58;
const RULER_H = 24;
const MIN_PPS = 4;
const MAX_PPS = 400;
const CONTENT_PAD_SEC = 30;

type DragMode = 'move' | 'trim-left' | 'trim-right' | 'scrub';

interface DragState {
  mode: DragMode;
  clipId: string | null;
  startX: number;
  startY: number;
  origStart: number;
  origIn: number;
  origOut: number;
  el: HTMLElement | null;
  pendingTrackId: string | null;
}

export class TimelineView {
  private pps = 40;
  private lastPlayhead = -1;
  private interacting = 0;

  private headersEl!: HTMLDivElement;
  private scrollEl!: HTMLDivElement;
  private contentEl!: HTMLDivElement;
  private lanesEl!: HTMLDivElement;
  private rulerEl!: HTMLCanvasElement;
  private playheadEl!: HTMLDivElement;
  private zoomLabel!: HTMLSpanElement;

  private drag: DragState | null = null;

  constructor(
    private root: HTMLElement,
    private toolbarEl: HTMLElement,
    private store: EditorStore,
    private hooks: TimelineHooks,
  ) {
    this.buildDom();
    this.wireToolbar();
    this.wirePointer();
    this.wireScrollSync();
    store.onChange((kind) => {
      if (kind === 'selection') {
        this.lanesEl.querySelectorAll<HTMLElement>('.clip-block').forEach((el) => el.classList.toggle('selected', el.dataset.clipId === store.selectedClipId));
        return;
      }
      if (kind === 'props') { this.syncTrackControls(); return; } // timeline geometry unaffected by prop tweaks
      this.refresh();
    });
    this.refresh();
  }

  // ── DOM construction ──────────────────────────────────────────────────────

  private buildDom(): void {
    this.root.innerHTML = '';
    this.root.classList.add('tl-body');

    this.headersEl = el<HTMLDivElement>('tl-headers');
    this.scrollEl = el<HTMLDivElement>('tl-scroll');
    this.contentEl = el<HTMLDivElement>('tl-content');
    this.rulerEl = document.createElement('canvas');
    this.rulerEl.className = 'tl-ruler';
    this.lanesEl = el<HTMLDivElement>('tl-lanes');
    this.playheadEl = el<HTMLDivElement>('tl-playhead');
    const head = el<HTMLDivElement>('tl-playhead-head');
    this.playheadEl.appendChild(head);

    this.contentEl.append(this.rulerEl, this.lanesEl, this.playheadEl);
    this.scrollEl.appendChild(this.contentEl);
    this.root.append(this.headersEl, this.scrollEl);

    this.zoomLabel = this.toolbarEl.querySelector('#zoom-label') as HTMLSpanElement;
  }

  private wireToolbar(): void {
    const on = (id: string, fn: () => void): void => {
      this.toolbarEl.querySelector(`#${id}`)?.addEventListener('click', fn);
    };
    on('tl-add-video', () => { this.store.addTrack('video'); });
    on('tl-add-audio', () => { this.store.addTrack('audio'); });
    on('tl-split', () => this.splitSelected());
    on('tl-delete', () => this.deleteSelected());
    on('tl-fit', () => this.setZoom((this.scrollEl.clientWidth - 40) / Math.max(1, this.store.timelineDuration())));
    on('tl-zoom-out', () => this.setZoom(this.pps / 1.4));
    on('tl-zoom-in', () => this.setZoom(this.pps * 1.4));

    // Ctrl+wheel zooms the timeline.
    this.scrollEl.addEventListener('wheel', (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      this.setZoom(this.pps * (e.deltaY < 0 ? 1.15 : 1 / 1.15));
    }, { passive: false });
  }

  private wireScrollSync(): void {
    // Vertical sync between header column and lanes scroller.
    let syncing = false;
    this.headersEl.addEventListener('scroll', () => {
      if (syncing) return;
      syncing = true;
      this.scrollEl.scrollTop = this.headersEl.scrollTop;
      syncing = false;
    });
    this.scrollEl.addEventListener('scroll', () => {
      if (syncing) return;
      syncing = true;
      this.headersEl.scrollTop = this.scrollEl.scrollTop;
      syncing = false;
    });
  }

  // ── Pointer interaction ───────────────────────────────────────────────────

  private wirePointer(): void {
    this.root.addEventListener('pointerdown', (e: PointerEvent) => this.onPointerDown(e));
    window.addEventListener('pointermove', (e: PointerEvent) => this.onPointerMove(e));
    window.addEventListener('pointerup', (e: PointerEvent) => this.onPointerUp(e));
    window.addEventListener('pointercancel', () => { this.drag = null; this.interacting = 0; this.refresh(); });
    this.root.addEventListener('dblclick', (e: MouseEvent) => {
      const block = (e.target as HTMLElement).closest('.clip-block') as HTMLElement | null;
      if (block?.dataset.clipId) {
        this.store.splitClipAt(block.dataset.clipId, this.hooks.getPlayhead());
      }
    });
  }

  private onPointerDown(e: PointerEvent): void {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;

    // Scrub: ruler or playhead head.
    if (target.closest('.tl-ruler') || target.closest('.tl-playhead-head')) {
      this.beginDrag({ mode: 'scrub', clipId: null, startX: e.clientX, startY: e.clientY, origStart: 0, origIn: 0, origOut: 0, el: null, pendingTrackId: null });
      this.scrubTo(e.clientX);
      e.preventDefault();
      return;
    }

    const handle = target.closest('.clip-handle') as HTMLElement | null;
    const block = target.closest('.clip-block') as HTMLElement | null;
    if (block?.dataset.clipId) {
      const clip = this.store.clipById(block.dataset.clipId);
      if (!clip) return;
      this.store.select(clip.id);
      const mode: DragMode = handle?.classList.contains('left') ? 'trim-left'
        : handle?.classList.contains('right') ? 'trim-right' : 'move';
      this.beginDrag({
        mode, clipId: clip.id, startX: e.clientX, startY: e.clientY,
        origStart: clip.timelineStart, origIn: clip.inPoint, origOut: clip.outPoint,
        el: block, pendingTrackId: null,
      });
      e.preventDefault();
      return;
    }

    // Clicked empty lane/ruler area → deselect.
    if (target.closest('.tl-lane') || target.closest('.tl-content')) {
      this.store.select(null);
    }
  }

  private onPointerMove(e: PointerEvent): void {
    const d = this.drag;
    if (!d) return;
    const dxSec = (e.clientX - d.startX) / this.pps;

    switch (d.mode) {
      case 'scrub':
        this.scrubTo(e.clientX);
        break;
      case 'move': {
        if (!d.el) break;
        const newStart = Math.max(0, d.origStart + dxSec);
        d.el.style.left = `${newStart * this.pps}px`;
        // Lane under pointer → candidate target track (kind must match).
        d.pendingTrackId = this.laneAtPointer(e.clientY, d.el);
        break;
      }
      case 'trim-left': {
        if (!d.el) break;
        const clip = this.store.clipById(d.clipId!);
        if (!clip) break;
        const maxIn = clip.outPoint - 0.05;
        const newIn = Math.min(Math.max(0, d.origIn - d.origStart, d.origIn + dxSec), maxIn);
        const shift = newIn - d.origIn;
        d.el.style.left = `${Math.max(0, d.origStart + shift) * this.pps}px`;
        d.el.style.width = `${Math.max(4, (d.origOut - newIn) * this.pps)}px`;
        break;
      }
      case 'trim-right': {
        if (!d.el) break;
        const clip = this.store.clipById(d.clipId!);
        if (!clip) break;
        const srcDur = this.store.sourceDuration(clip);
        const newOut = Math.min(Math.max(clip.inPoint + 0.05, d.origOut + dxSec), srcDur);
        d.el.style.width = `${Math.max(4, (newOut - clip.inPoint) * this.pps)}px`;
        break;
      }
    }
  }

  private onPointerUp(_e: PointerEvent): void {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    // Decrement BEFORE committing: the commit emits a store change whose
    // rebuild must not be suppressed by the interacting guard.
    this.interacting = Math.max(0, this.interacting - 1);
    this.lanesEl.querySelectorAll('.tl-lane.drop-target').forEach((n) => n.classList.remove('drop-target'));

    switch (d.mode) {
      case 'move': {
        const dxSec = (_e.clientX - d.startX) / this.pps;
        this.store.moveClip(d.clipId!, Math.max(0, d.origStart + dxSec), d.pendingTrackId ?? undefined);
        break;
      }
      case 'trim-left': {
        const clip = this.store.clipById(d.clipId!);
        if (clip) {
          const dxSec = (_e.clientX - d.startX) / this.pps;
          const newIn = Math.min(Math.max(0, d.origIn - d.origStart, d.origIn + dxSec), clip.outPoint - 0.05);
          this.store.trimClipLeft(clip.id, newIn);
        }
        break;
      }
      case 'trim-right': {
        const clip = this.store.clipById(d.clipId!);
        if (clip) {
          const dxSec = (_e.clientX - d.startX) / this.pps;
          const srcDur = this.store.sourceDuration(clip);
          const newOut = Math.min(Math.max(clip.inPoint + 0.05, d.origOut + dxSec), srcDur);
          this.store.trimClipRight(clip.id, newOut);
        }
        break;
      }
      case 'scrub':
        break; // seeks already streamed during move
    }
  }

  private beginDrag(d: DragState): void {
    this.drag = d;
    this.interacting++;
  }

  private scrubTo(clientX: number): void {
    const rect = this.contentEl.getBoundingClientRect();
    const t = Math.max(0, (clientX - rect.left) / this.pps);
    this.hooks.onSeek(t);
  }

  /** Which lane is under the pointer? Returns trackId if kind-compatible. */
  private laneAtPointer(clientY: number, dragEl: HTMLElement): string | null {
    const clip = this.store.clipById(dragEl.dataset.clipId ?? '');
    if (!clip) return null;
    const lanes = this.lanesEl.querySelectorAll<HTMLElement>('.tl-lane');
    for (const lane of lanes) {
      const r = lane.getBoundingClientRect();
      if (clientY >= r.top && clientY < r.bottom) {
        const trackId = lane.dataset.trackId ?? null;
        if (!trackId) return null;
        const track = this.store.trackById(trackId);
        if (track && track.kind === clip.kind) {
          lanes.forEach((n) => n.classList.toggle('drop-target', n === lane));
          return trackId;
        }
        lanes.forEach((n) => n.classList.remove('drop-target'));
        return null;
      }
    }
    return null;
  }

  // ── Public API ────────────────────────────────────────────────────────────

  splitSelected(): void {
    if (this.store.selectedClipId) {
      this.store.splitClipAt(this.store.selectedClipId, this.hooks.getPlayhead());
    }
  }

  deleteSelected(): void {
    if (this.store.selectedClipId) this.store.deleteClip(this.store.selectedClipId);
  }

  setZoom(pps: number): void {
    this.lastPlayhead = -1;
    this.pps = Math.min(MAX_PPS, Math.max(MIN_PPS, pps));
    this.refresh();
  }

  /** Per-frame playhead mirror from the SAB (transform-only, no layout). */
  updatePlayhead(): void {
    const t = this.hooks.getPlayhead();
    if (t === this.lastPlayhead) return;
    this.lastPlayhead = t;
    this.playheadEl.style.transform = `translateX(${(t * this.pps).toFixed(1)}px)`;
    // Keep the playhead in view during playback (unless the user is dragging).
    if (this.interacting > 0) return;
    const x = t * this.pps;
    const sl = this.scrollEl.scrollLeft;
    const cw = this.scrollEl.clientWidth;
    if (x < sl + 20 || x > sl + cw - 60) {
      this.scrollEl.scrollLeft = Math.max(0, x - cw / 3);
    }
  }

  // ── Rebuild ───────────────────────────────────────────────────────────────

  refresh(): void {
    if (this.interacting > 0) return; // live drag/slider in progress — skip rebuild
    this.renderHeaders();
    this.renderLanes();
    this.drawRuler();
    this.updateContentWidth();
  }

  private updateContentWidth(): void {
    const dur = Math.max(this.store.timelineDuration(), 1) + CONTENT_PAD_SEC;
    this.contentEl.style.width = `${Math.ceil(dur * this.pps)}px`;
    if (this.zoomLabel) this.zoomLabel.textContent = `${Math.round(this.pps)} px/s`;
  }

  private trackLabel(track: TrackModel): string {
    const sameKind = this.store.tracks.filter((t) => t.kind === track.kind);
    const n = sameKind.findIndex((t) => t.id === track.id) + 1;
    return `${track.kind === 'video' ? 'V' : 'A'}${n}`;
  }

  private syncTrackControls(): void {
    for (const track of this.store.tracks) {
      const row = this.headersEl.querySelector<HTMLElement>(`[data-track-id="${track.id}"]`);
      row?.querySelectorAll<HTMLButtonElement>('.tl-ms-btn').forEach((button) => {
        const active = button.title === 'Mute' ? track.muted : !!track.soloed;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', String(active));
      });
    }
  }

  private renderHeaders(): void {
    this.headersEl.innerHTML = '';
    const spacer = el<HTMLDivElement>('tl-header-spacer');
    spacer.style.height = `${RULER_H}px`;
    this.headersEl.appendChild(spacer);

    for (const track of this.store.tracks) {
      const row = el<HTMLDivElement>('tl-header-row');
      row.dataset.trackId = track.id;

      const label = el<HTMLSpanElement>('tl-track-name');
      label.textContent = this.trackLabel(track);
      row.appendChild(label);

      if (track.kind === 'audio') {
        const gain = document.createElement('input');
        gain.type = 'range'; gain.min = '0'; gain.max = '2'; gain.step = '0.01';
        gain.value = String(track.gain);
        gain.className = 'tl-gain';
        gain.title = 'Track gain';
        gain.setAttribute('aria-label', `${this.trackLabel(track)} gain`);
        gain.addEventListener('pointerdown', () => { this.interacting++; });
        const finishGain = () => { this.interacting = Math.max(0, this.interacting - 1); };
        gain.addEventListener('pointerup', finishGain);
        gain.addEventListener('pointercancel', finishGain);
        gain.addEventListener('input', () => { this.store.setTrackGain(track.id, Number(gain.value)); });
        gain.addEventListener('change', () => { this.interacting = Math.max(0, this.interacting - 1); this.refresh(); });
        row.appendChild(gain);

        const m = btn<HTMLButtonElement>('tl-ms-btn');
        m.textContent = 'M';
        m.classList.toggle('active', track.muted);
        m.title = 'Mute';
        m.setAttribute('aria-pressed', String(track.muted));
        m.addEventListener('click', () => { this.store.setTrackMuted(track.id, !track.muted); });
        row.appendChild(m);

        const s = btn<HTMLButtonElement>('tl-ms-btn');
        s.textContent = 'S';
        s.classList.toggle('active', !!track.soloed);
        s.title = 'Solo';
        s.setAttribute('aria-pressed', String(!!track.soloed));
        s.addEventListener('click', () => { this.store.toggleTrackSolo(track.id); });
        row.appendChild(s);
      }

      const del = btn<HTMLButtonElement>('tl-track-del');
      del.textContent = '×';
      del.title = 'Remove track';
      const hasClips = this.store.clipsOnTrack(track.id).length > 0;
      del.disabled = hasClips;
      del.addEventListener('click', () => { this.store.removeTrack(track.id); });
      row.appendChild(del);

      row.style.height = `${LANE_H}px`;
      this.headersEl.appendChild(row);
    }
  }

  private renderLanes(): void {
    this.lanesEl.innerHTML = '';
    for (const track of this.store.tracks) {
      const lane = el<HTMLDivElement>('tl-lane');
      lane.dataset.trackId = track.id;
      lane.style.height = `${LANE_H}px`;
      if (track.kind === 'audio') lane.classList.add('lane-audio');

      for (const clip of this.store.clipsOnTrack(track.id)) {
        lane.appendChild(this.buildClipBlock(clip));
      }
      this.lanesEl.appendChild(lane);
    }
  }

  private buildClipBlock(clip: ClipModel): HTMLElement {
    const block = el<HTMLDivElement>('clip-block');
    block.dataset.clipId = clip.id;
    block.tabIndex = 0;
    block.setAttribute('role', 'button');
    block.setAttribute('aria-label', `Select ${this.store.sources.get(clip.sourceId)?.name ?? clip.kind} clip`);
    block.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); this.store.select(clip.id); }
    });
    block.classList.add(clip.kind === 'video' ? 'clip-video' : 'clip-audio');
    if (clip.id === this.store.selectedClipId) block.classList.add('selected');

    const start = clip.timelineStart;
    const dur = Math.max(0.001, clip.outPoint - clip.inPoint);
    block.style.left = `${start * this.pps}px`;
    block.style.width = `${Math.max(4, dur * this.pps)}px`;
    block.style.top = '3px';
    block.style.bottom = '3px';

    const label = el<HTMLSpanElement>('clip-label');
    const srcName = this.store.sources.get(clip.sourceId)?.name ?? clip.sourceId;
    label.textContent = `${clip.kind === 'video' ? '🎬' : '🔊'} ${srcName}`;
    label.title = `${srcName}\nin ${clip.inPoint.toFixed(2)}s → out ${clip.outPoint.toFixed(2)}s`;
    block.appendChild(label);

    const hl = el<HTMLDivElement>('clip-handle left');
    const hr = el<HTMLDivElement>('clip-handle right');
    block.append(hl, hr);
    return block;
  }

  private drawRuler(): void {
    const width = Math.max(1, Math.ceil((this.store.timelineDuration() + CONTENT_PAD_SEC) * this.pps));
    const dpr = window.devicePixelRatio || 1;
    this.rulerEl.width = Math.ceil(width * dpr);
    this.rulerEl.height = Math.ceil(RULER_H * dpr);
    this.rulerEl.style.width = `${width}px`;
    this.rulerEl.style.height = `${RULER_H}px`;

    const ctx = this.rulerEl.getContext('2d');
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, RULER_H);
    ctx.fillStyle = '#1d2026';
    ctx.fillRect(0, 0, width, RULER_H);
    ctx.strokeStyle = '#3a4150';
    ctx.fillStyle = '#8a919e';
    ctx.font = '10px system-ui, sans-serif';
    ctx.lineWidth = 1;

    // Choose a tick step that keeps ≥64px between labels.
    const steps = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
    const step = steps.find((s) => s * this.pps >= 64) ?? 7200;

    const totalSec = width / this.pps;
    for (let t = 0; t <= totalSec; t += step) {
      const x = Math.round(t * this.pps) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, RULER_H - 8);
      ctx.lineTo(x, RULER_H);
      ctx.stroke();
      ctx.fillText(formatTick(t, step), x + 3, RULER_H - 11);
      // Minor ticks at half-step.
      const xm = Math.round((t + step / 2) * this.pps) + 0.5;
      if (t + step / 2 <= totalSec) {
        ctx.beginPath();
        ctx.moveTo(xm, RULER_H - 4);
        ctx.lineTo(xm, RULER_H);
        ctx.stroke();
      }
    }
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function el<T extends HTMLElement>(className: string): T {
  const node = document.createElement('div');
  node.className = className;
  return node as unknown as T;
}

function btn<T extends HTMLButtonElement>(className: string): T {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = className;
  return node as unknown as T;
}

function formatTick(t: number, step: number): string {
  const m = Math.floor(t / 60);
  const s = t % 60;
  if (m > 0) return `${m}:${String(Math.floor(s)).padStart(2, '0')}`;
  return step < 1 ? `${s.toFixed(1)}s` : `${Math.floor(s)}s`;
}

/**
 * InspectorView — per-clip property panel (spec §3 "shader parameter sliders",
 * transform & crop controls).
 *
 * Rebuilds only when the selection or clip set changes; slider drags mutate
 * the store directly and are throttled into graph syncs by main.ts, so the
 * panel never loses focus mid-drag.
 */

import type { EditorStore } from './store';
import type { ClipModel, EffectShaderId } from '../shared/editor-state';
import { EFFECTS } from '../render/effects';

export class InspectorView {
  private lastSignature = '';

  constructor(private root: HTMLElement, private store: EditorStore) {
    store.onChange((kind) => {
      // Prop tweaks driven by this panel's own sliders must not rebuild it.
      if (kind === 'props' && this.root.dataset.builtFor === (this.store.selectedClipId ?? '') && this.root.contains(document.activeElement)) return;
      this.refresh(kind === 'history' || kind === 'props');
    });
    this.refresh();
  }

  refresh(force = false): void {
    const clip = this.store.clipById(this.store.selectedClipId);
    const signature = clip ? `${clip.id}|${this.store.clips.length}|${this.store.tracks.length}|${clip.inPoint}|${clip.outPoint}|${clip.timelineStart}` : 'none';
    if (!force && signature === this.lastSignature) return;
    this.lastSignature = signature;
    this.root.dataset.builtFor = clip?.id ?? '';

    this.root.innerHTML = '';
    const title = document.createElement('h2');
    title.textContent = clip ? 'Clip' : 'Inspector';
    this.root.appendChild(title);

    if (!clip) {
      const hint = document.createElement('p');
      hint.className = 'inspector-hint';
      hint.textContent = 'Select a clip on the timeline to edit its transform, crop, opacity and effects.';
      this.root.appendChild(hint);
      return;
    }

    this.root.appendChild(this.buildInfo(clip));
    if (clip.kind === 'video') {
      this.root.appendChild(this.buildTransform(clip));
      this.root.appendChild(this.buildEffects(clip));
    } else {
      const hint = document.createElement('p');
      hint.className = 'inspector-hint';
      hint.textContent = 'Audio clip — mix controls (gain / mute / solo) live on its track header.';
      this.root.appendChild(hint);
    }
  }

  private buildInfo(clip: ClipModel): HTMLElement {
    const sec = document.createElement('section');
    sec.className = 'inspector-section';
    const src = this.store.sources.get(clip.sourceId);
    addRow(sec, 'Source', src?.name ?? clip.sourceId);
    addRow(sec, 'Media track', `#${clip.sourceTrackIdx}`);
    addRow(sec, 'In → Out', `${clip.inPoint.toFixed(2)}s → ${clip.outPoint.toFixed(2)}s`);
    addRow(sec, 'Timeline', `${clip.timelineStart.toFixed(2)}s → ${(clip.timelineStart + clip.outPoint - clip.inPoint).toFixed(2)}s`);
    return sec;
  }

  private buildTransform(clip: ClipModel): HTMLElement {
    const sec = document.createElement('section');
    sec.className = 'inspector-section';
    const h = document.createElement('h3');
    h.textContent = 'Transform & Crop';
    sec.appendChild(h);

    sec.appendChild(slider('X', clip.x, -1, 1, 0.01, (v) => this.store.updateClip(clip.id, { x: v })));
    sec.appendChild(slider('Y', clip.y, -1, 1, 0.01, (v) => this.store.updateClip(clip.id, { y: v })));
    sec.appendChild(slider('Scale', clip.scale, 0.1, 4, 0.01, (v) => this.store.updateClip(clip.id, { scale: v })));
    sec.appendChild(slider('Rotation°', clip.rotationDeg, -180, 180, 1, (v) => this.store.updateClip(clip.id, { rotationDeg: v })));
    sec.appendChild(slider('Opacity', clip.opacity, 0, 1, 0.01, (v) => this.store.updateClip(clip.id, { opacity: v })));
    sec.appendChild(slider('Crop L', clip.cropL, 0, 0.45, 0.005, (v) => this.store.updateClip(clip.id, { cropL: v })));
    sec.appendChild(slider('Crop T', clip.cropT, 0, 0.45, 0.005, (v) => this.store.updateClip(clip.id, { cropT: v })));
    sec.appendChild(slider('Crop R', clip.cropR, 0, 0.45, 0.005, (v) => this.store.updateClip(clip.id, { cropR: v })));
    sec.appendChild(slider('Crop B', clip.cropB, 0, 0.45, 0.005, (v) => this.store.updateClip(clip.id, { cropB: v })));
    return sec;
  }

  private buildEffects(clip: ClipModel): HTMLElement {
    const sec = document.createElement('section');
    sec.className = 'inspector-section';
    const h = document.createElement('h3');
    h.textContent = 'Effects';
    sec.appendChild(h);

    for (const def of EFFECTS) {
      const inst = clip.effects.find((e) => e.shaderId === def.id);
      const enabled = inst?.enabled ?? false;

      const row = document.createElement('label');
      row.className = 'effect-row';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = enabled;
      cb.addEventListener('change', () => {
        this.store.setEffectEnabled(clip.id, def.id as EffectShaderId, cb.checked);
        this.refresh(true); // force rebuild to show/hide param sliders
      });
      row.appendChild(cb);
      row.appendChild(document.createTextNode(def.label));
      sec.appendChild(row);

      if (enabled && inst) {
        for (const p of def.params) {
          sec.appendChild(slider(
            p.label,
            inst.params[p.key] ?? p.min,
            p.min, p.max, p.step,
            (v) => this.store.setEffectParam(clip.id, def.id as EffectShaderId, p.key, v),
          ));
        }
      }
    }
    return sec;
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function addRow(sec: HTMLElement, label: string, value: string): void {
  const row = document.createElement('div');
  row.className = 'inspector-row';
  const k = document.createElement('span');
  k.textContent = label;
  const v = document.createElement('span');
  v.className = 'inspector-value';
  v.textContent = value;
  row.append(k, v);
  sec.appendChild(row);
}

function slider(
  label: string,
  value: number,
  min: number,
  max: number,
  stepSize: number,
  onInput: (v: number) => void,
): HTMLElement {
  const row = document.createElement('div');
  row.className = 'inspector-row inspector-slider';

  const k = document.createElement('span');
  k.textContent = label;
  const input = document.createElement('input');
  input.type = 'range';
  input.setAttribute('aria-label', label);
  input.min = String(min);
  input.max = String(max);
  input.step = String(stepSize);
  input.value = String(value);
  const val = document.createElement('span');
  val.className = 'inspector-value';
  val.textContent = formatNum(value);

  input.addEventListener('input', () => {
    const v = Number(input.value);
    val.textContent = formatNum(v);
    onInput(v);
  });

  row.append(k, input, val);
  return row;
}

function formatNum(v: number): string {
  return Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 1 ? v.toFixed(2) : v.toFixed(3);
}

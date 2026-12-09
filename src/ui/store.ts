/**
 * EditorStore — Main-Thread source of truth for tracks/clips/effects.
 *
 * Views (timeline, inspector, crop overlay) read from the store and mutate it
 * through these methods; every mutation emits a ChangeKind so subscribers can
 * decide how much to re-render. main.ts coalesces emissions into throttled
 * RenderGraphSnapshot posts to the Render Worker — user-driven rate only,
 * never per-frame (spec §2.1).
 */

import type { TrackModel, ClipModel, SourceInfo, OutputCrop, EffectShaderId } from '../shared/editor-state';
import { newClipId, newTrackId, makeEffect } from '../shared/editor-state';

export type ChangeKind = 'structure' | 'geometry' | 'props' | 'selection' | 'history';

const MIN_CLIP_SEC = 0.05;
export interface EditorSnapshot {
  sources: SourceInfo[];
  tracks: TrackModel[];
  clips: ClipModel[];
  outputCrop: OutputCrop;
  selectedClipId: string | null;
}

export class EditorStore {
  readonly sources = new Map<string, SourceInfo>();
  tracks: TrackModel[] = [];
  clips: ClipModel[] = [];
  outputCrop: OutputCrop = { x: 0, y: 0, w: 1, h: 1 };
  selectedClipId: string | null = null;

  private past: EditorSnapshot[] = [];
  private future: EditorSnapshot[] = [];
  private current: EditorSnapshot = this.snapshot();
  private transaction: EditorSnapshot | null = null;
  get canUndo(): boolean { return this.past.length > 0; }
  get canRedo(): boolean { return this.future.length > 0; }
  snapshot(): EditorSnapshot {
    return structuredClone({ sources: [...this.sources.values()], tracks: this.tracks,
      clips: this.clips, outputCrop: this.outputCrop, selectedClipId: this.selectedClipId });
  }
  beginEdit(): void { if (!this.transaction) this.transaction = this.snapshot(); }
  endEdit(): void {
    if (!this.transaction) return;
    const before = this.transaction;
    this.transaction = null;
    if (JSON.stringify([before.tracks, before.clips, before.outputCrop]) !== JSON.stringify([this.tracks, this.clips, this.outputCrop])) {
      this.past.push(before); this.past = this.past.slice(-100); this.future = [];
    }
    this.current = this.snapshot();
    this.notify('selection');
  }
  undo(): void {
    this.endEdit();
    const previous = this.past.pop(); if (!previous) return;
    this.future.push(this.snapshot()); this.restore(previous);
  }
  redo(): void {
    this.endEdit();
    const next = this.future.pop(); if (!next) return;
    this.past.push(this.snapshot()); this.restore(next);
  }
  restore(snapshot: EditorSnapshot, resetHistory = false): void {
    const copy = structuredClone(snapshot);
    this.sources.clear(); for (const source of copy.sources) this.sources.set(source.fileId, source);
    this.tracks = copy.tracks; this.clips = copy.clips; this.outputCrop = copy.outputCrop;
    this.selectedClipId = copy.selectedClipId;
    this.transaction = null;
    if (resetHistory) { this.past = []; this.future = []; }
    this.current = this.snapshot(); this.notify('history');
  }
  private notify(kind: ChangeKind): void { for (const fn of this.listeners) fn(kind); }

  private listeners = new Set<(kind: ChangeKind) => void>();

  onChange(fn: (kind: ChangeKind) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  private emit(kind: ChangeKind): void {
    if (kind !== 'selection' && !this.transaction) {
      this.past.push(this.current); this.past = this.past.slice(-100); this.future = [];
    }
    this.current = this.snapshot();
    this.notify(kind);
  }

  // ── Queries ───────────────────────────────────────────────────────────────

  clipById(id: string | null): ClipModel | undefined {
    return id ? this.clips.find((c) => c.id === id) : undefined;
  }

  trackById(id: string): TrackModel | undefined {
    return this.tracks.find((t) => t.id === id);
  }

  clipsOnTrack(trackId: string): ClipModel[] {
    return this.clips.filter((c) => c.trackId === trackId);
  }

  clipEndSec(clip: ClipModel): number {
    return clip.timelineStart + Math.max(0, clip.outPoint - clip.inPoint);
  }

  /** Source media duration for a clip's source track (seconds). */
  sourceDuration(clip: ClipModel): number {
    const src = this.sources.get(clip.sourceId);
    const t = src?.tracks.find((tr) => tr.trackIdx === clip.sourceTrackIdx);
    return src?.imageBlob && !src.animation ? Math.max(3600, clip.outPoint) : t?.durationSec ?? clip.outPoint;
  }

  timelineDuration(): number {
    if (this.clips.length === 0) return 0;
    return Math.max(...this.clips.map((c) => this.clipEndSec(c)));
  }

  // ── Sources ───────────────────────────────────────────────────────────────

  /** Register an indexed file and auto-create one track + full-length clip per media track. */
  addSource(info: SourceInfo, placement: 'append' | 'overlay' = 'append'): void {
    const start = placement === 'append' ? this.timelineDuration() : 0;
    const linkId = crypto.randomUUID();
    const occupied = new Set<string>();
    this.sources.set(info.fileId, info);
    let videoZ = this.tracks.reduce((m, t) => (t.kind === 'video' ? Math.max(m, t.z) : m), 0);
    for (const t of info.tracks) {
      if (t.kind !== 'video' && t.kind !== 'audio') continue;
      const existing = placement === 'append' ? this.tracks.find((track) => track.kind === t.kind && !occupied.has(track.id)) : undefined;
      const trackId = existing?.id ?? newTrackId(t.kind);
      occupied.add(trackId);
      if (!existing) this.tracks.push({ id: trackId, kind: t.kind, z: t.kind === 'video' ? ++videoZ : 0, gain: 1, muted: false });
      this.clips.push({
        id: newClipId(),
        sourceId: info.fileId,
        sourceTrackIdx: t.trackIdx,
        kind: t.kind,
        trackId,
        timelineStart: start + (t.presentationStartSec ?? 0),
        linkId,
        inPoint: t.presentationStartSec ?? 0,
        outPoint: t.durationSec,
        x: 0, y: 0, scale: 1, rotationDeg: t.rotationDeg ?? 0,
        cropL: 0, cropT: 0, cropR: 0, cropB: 0,
        opacity: 1,
        effects: [],
      });
    }
    this.emit('structure');
  }

  removeSource(fileId: string): void {
    const affectedTracks = new Set(this.clips.filter((c) => c.sourceId === fileId).map((c) => c.trackId));
    this.sources.delete(fileId);
    this.clips = this.clips.filter((c) => c.sourceId !== fileId);
    this.tracks = this.tracks.filter((t) => !affectedTracks.has(t.id) || this.clipsOnTrack(t.id).length > 0);
    if (this.selectedClipId && !this.clipById(this.selectedClipId)) this.selectedClipId = null;
    this.emit('structure');
  }

  // ── Selection ─────────────────────────────────────────────────────────────

  select(clipId: string | null): void {
    if (this.selectedClipId === clipId) return;
    this.selectedClipId = clipId;
    this.emit('selection');
  }

  // ── Tracks ────────────────────────────────────────────────────────────────

  addTrack(kind: 'video' | 'audio'): TrackModel {
    const z = kind === 'video'
      ? this.tracks.reduce((m, t) => (t.kind === 'video' ? Math.max(m, t.z) : m), 0) + 1
      : 0;
    const track: TrackModel = { id: newTrackId(kind), kind, z, gain: 1, muted: false };
    this.tracks.push(track);
    this.emit('structure');
    return track;
  }

  /** Removes a track only when it holds no clips. Returns success. */
  removeTrack(trackId: string): boolean {
    if (this.clipsOnTrack(trackId).length > 0) return false;
    this.tracks = this.tracks.filter((t) => t.id !== trackId);
    this.emit('structure');
    return true;
  }

  setTrackGain(trackId: string, gain: number): void {
    const t = this.trackById(trackId);
    if (t) { t.gain = gain; this.emit('props'); }
  }

  setTrackMuted(trackId: string, muted: boolean): void {
    const t = this.trackById(trackId);
    if (t) { t.muted = muted; this.emit('props'); }
  }

  /** Solo is exclusive-ish: toggling one on leaves others as-is; mixer applies "any solo ⇒ non-solo muted". */
  toggleTrackSolo(trackId: string): void {
    const t = this.trackById(trackId);
    if (!t) return;
    t.soloed = !t.soloed;
    this.emit('props');
  }

  anySolo(): boolean {
    return this.tracks.some((t) => t.kind === 'audio' && t.soloed === true);
  }

  isTrackSoloed(trackId: string): boolean {
    return this.trackById(trackId)?.soloed === true;
  }

  // ── Clips ─────────────────────────────────────────────────────────────────

  updateClip(clipId: string, patch: Partial<ClipModel>, kind: ChangeKind = 'props'): void {
    const clip = this.clipById(clipId);
    if (!clip) return;
    Object.assign(clip, patch);
    this.emit(kind);
  }

  /** Move a clip in time and/or onto another track (kind must match). */
  moveClip(clipId: string, timelineStart: number, trackId?: string): void {
    const clip = this.clipById(clipId);
    if (!clip) return;
    const members = this.linkedClips(clip);
    const delta = Math.max(timelineStart - clip.timelineStart, -Math.min(...members.map((c) => c.timelineStart)));
    for (const member of members) member.timelineStart += delta;
    if (trackId && trackId !== clip.trackId) {
      const target = this.trackById(trackId);
      if (target && target.kind === clip.kind) clip.trackId = trackId;
    }
    this.emit('geometry');
  }

  /** Trim the left edge: shifts timelineStart and inPoint together (ripple). */
  trimClipLeft(clipId: string, newInPoint: number): void {
    const clip = this.clipById(clipId);
    if (!clip) return;
    const members = this.linkedClips(clip);
    const lo = Math.max(...members.map((c) => Math.max(-c.inPoint, -c.timelineStart)));
    const hi = Math.min(...members.map((c) => c.outPoint - c.inPoint - MIN_CLIP_SEC));
    const delta = clamp(newInPoint - clip.inPoint, lo, hi);
    for (const member of members) { member.inPoint += delta; member.timelineStart += delta; }
    this.emit('geometry');
  }

  /** Trim the right edge: extends/shrinks outPoint. */
  trimClipRight(clipId: string, newOutPoint: number): void {
    const clip = this.clipById(clipId);
    if (!clip) return;
    const members = this.linkedClips(clip);
    const lo = Math.max(...members.map((c) => c.inPoint + MIN_CLIP_SEC - c.outPoint));
    const hi = Math.min(...members.map((c) => this.sourceDuration(c) - c.outPoint));
    const delta = clamp(newOutPoint - clip.outPoint, lo, hi);
    for (const member of members) member.outPoint += delta;
    this.emit('geometry');
  }

  /** Split a clip at timeline position t → two clips. Returns the new right half. */
  splitClipAt(clipId: string, tSec: number): ClipModel | null {
    const clip = this.clipById(clipId);
    if (!clip) return null;
    const start = clip.timelineStart;
    const end = this.clipEndSec(clip);
    if (tSec <= start + MIN_CLIP_SEC || tSec >= end - MIN_CLIP_SEC) return null;

    const members = this.linkedClips(clip);
    if (members.some((c) => tSec <= c.timelineStart + MIN_CLIP_SEC || tSec >= this.clipEndSec(c) - MIN_CLIP_SEC)) return null;
    const linkId = crypto.randomUUID();
    let selectedRight: ClipModel | null = null;
    for (const member of members) {
      const right: ClipModel = { ...structuredClone(member), id: newClipId(), linkId,
        timelineStart: tSec, inPoint: member.inPoint + tSec - member.timelineStart };
      member.outPoint = right.inPoint; this.clips.push(right);
      if (member.id === clip.id) selectedRight = right;
    }
    this.emit('structure');
    return selectedRight;
  }

  linkedClips(clip: ClipModel): ClipModel[] {
    return clip.linkId ? this.clips.filter((c) => c.linkId === clip.linkId) : [clip];
  }
  unlinkClip(clipId: string): void {
    const clip = this.clipById(clipId); if (!clip?.linkId) return;
    for (const member of this.linkedClips(clip)) delete member.linkId;
    this.emit('structure');
  }
  duplicateClip(clipId: string): void {
    const clip = this.clipById(clipId); if (!clip) return;
    const members = this.linkedClips(clip);
    const linkId = crypto.randomUUID();
    const duration = Math.max(...members.map((c) => this.clipEndSec(c))) - Math.min(...members.map((c) => c.timelineStart));
    const copies = members.map((c) => ({ ...structuredClone(c), id: newClipId(), linkId, timelineStart: c.timelineStart + duration }));
    this.clips.push(...copies); this.selectedClipId = copies[0].id; this.emit('structure');
  }
  deleteClip(clipId: string): void {
    const clip = this.clipById(clipId); if (!clip) return;
    const ids = new Set(this.linkedClips(clip).map((c) => c.id));
    this.clips = this.clips.filter((c) => !ids.has(c.id));
    if (this.selectedClipId && ids.has(this.selectedClipId)) this.selectedClipId = null;
    this.emit('structure');
  }

  // ── Effects ───────────────────────────────────────────────────────────────

  setEffectEnabled(clipId: string, shaderId: EffectShaderId, enabled: boolean): void {
    const clip = this.clipById(clipId);
    if (!clip) return;
    let inst = clip.effects.find((e) => e.shaderId === shaderId);
    if (!inst) {
      inst = makeEffect(shaderId);
      clip.effects.push(inst);
    }
    inst.enabled = enabled;
    this.emit('props');
  }

  setEffectParam(clipId: string, shaderId: EffectShaderId, key: string, value: number): void {
    const clip = this.clipById(clipId);
    const inst = clip?.effects.find((e) => e.shaderId === shaderId);
    if (!inst) return;
    inst.params[key] = value;
    this.emit('props');
  }

  // ── Output crop ───────────────────────────────────────────────────────────

  setOutputCrop(crop: OutputCrop): void {
    this.outputCrop = crop;
    this.emit('props');
  }
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

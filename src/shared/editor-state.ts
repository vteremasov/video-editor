/**
 * Editor domain model + cross-thread render graph types.
 *
 * The Main Thread owns the authoritative editor state (tracks/clips/effects).
 * On every user-driven change it serializes a RenderGraphSnapshot and posts it
 * to the Render Worker (slow path — user interaction rate, never per-frame).
 * The worker rebuilds its decode/composite scene from the snapshot.
 */

import type { SourceInfo, SourceTrackInfo } from './source-info';

export type { SourceInfo, SourceTrackInfo };

export type EffectShaderId = 'grading' | 'vignette' | 'blur';

export interface EffectInstance {
  shaderId: EffectShaderId;
  enabled: boolean;
  /** Shader-specific numeric parameters (see src/render/effects.ts for keys). */
  params: Record<string, number>;
}

export interface ClipModel {
  /** Members are moved, trimmed, split and deleted together. */
  linkId?: string;
  id: string;
  sourceId: string;
  /** Which media track inside the source this clip plays (index into SourceInfo.tracks). */
  sourceTrackIdx: number;
  kind: 'video' | 'audio';
  trackId: string;
  /** Seconds on the editor timeline where the clip starts. */
  timelineStart: number;
  /** Seconds into the SOURCE media (trim handles). */
  inPoint: number;
  outPoint: number;

  // ── Video transform (normalized output space; ignored for audio) ──
  /** Center offset, -1..1 of output width/height. */
  x: number;
  y: number;
  /** 1 = fit source into output preserving aspect. */
  scale: number;
  /** Degrees, clockwise. */
  rotationDeg: number;
  /** Source UV crop (0..1 each side) — clip-level crop before transform. */
  cropL: number;
  cropT: number;
  cropR: number;
  cropB: number;
  opacity: number;

  effects: EffectInstance[];
}

export interface TrackModel {
  id: string;
  kind: 'video' | 'audio';
  /** Compositing order for video tracks: higher z renders on top. */
  z: number;
  /** Audio only: linear gain applied in the mixer worklet. */
  gain: number;
  muted: boolean;
  /** Audio only: solo flag — when any track is soloed, non-soloed tracks mute. */
  soloed?: boolean;
}

/** Normalized bounding box of the composited scene that maps to the output. */
export interface OutputCrop {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface RenderGraphSnapshot {
  sources: SourceInfo[];
  tracks: TrackModel[];
  clips: ClipModel[];
  outputCrop: OutputCrop;
}

// ── Defaults & factories (used by the Main Thread UI) ───────────────────────

export const DEFAULT_EFFECT_PARAMS: Record<EffectShaderId, Record<string, number>> = {
  grading: { brightness: 0, contrast: 1, saturation: 1, grayscale: 0 },
  vignette: { radius: 0.75, softness: 0.45, shift: 0.0035 },
  blur: { radius: 3 },
};

export function makeEffect(shaderId: EffectShaderId): EffectInstance {
  return {
    shaderId,
    enabled: false,
    params: { ...DEFAULT_EFFECT_PARAMS[shaderId] },
  };
}

let clipSeq = 0;
export function newClipId(): string {
  return `clip-${++clipSeq}-${crypto.randomUUID()}`;
}

let trackSeq = 0;
export function newTrackId(kind: 'video' | 'audio'): string {
  return `${kind}-track-${++trackSeq}-${crypto.randomUUID()}`;
}

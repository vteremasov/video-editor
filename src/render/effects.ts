/**
 * Built-in real-time shader effects (spec §3 "Shader Effects Pipeline").
 *
 * Each effect is a sequence of fragment-shader PASSES executed through the
 * compositor's ping-pong FBO chain. Parameter metadata lives here too, so the
 * inspector UI and the GL uniform setters share one source of truth.
 */

import type { EffectShaderId } from '../shared/editor-state';

export interface EffectParamDef {
  key: string;
  label: string;
  min: number;
  max: number;
  step: number;
}

export interface EffectPass {
  fragmentSrc: string;
}

export interface EffectDef {
  id: EffectShaderId;
  label: string;
  passes: EffectPass[];
  params: EffectParamDef[];
}

// ── Shared fullscreen-quad fragment prelude ─────────────────────────────────
// Every effect pass samples `uTex` at `vUV` (varying from the blit vertex
// shader) and writes `outColor`.

const QUAD_VS = `#version 300 es
out vec2 vUV;
void main() {
  vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
  vUV = corner; // texture v=0 is the top row (texImage2D order) → NDC y-up handled by RT sampling
}`;

// ── 1. Color Grading ────────────────────────────────────────────────────────

const GRADING_FS = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform float uBrightness; // -1..1
uniform float uContrast;   // 0..2 (1 = neutral)
uniform float uSaturation; // 0..2 (1 = neutral)
uniform float uGrayscale;  // 0..1
in vec2 vUV;
out vec4 outColor;
void main() {
  vec4 tex = texture(uTex, vUV);
  vec3 c = tex.rgb;
  // Contrast around mid-gray, then brightness offset.
  c = (c - 0.5) * uContrast + 0.5 + uBrightness;
  float luma = dot(clamp(c, 0.0, 1.0), vec3(0.299, 0.587, 0.114));
  // Saturation around luma, then grayscale mix.
  c = mix(vec3(luma), c, uSaturation);
  c = mix(c, vec3(luma), uGrayscale);
  outColor = vec4(clamp(c, 0.0, 1.0), tex.a);
}`;

// ── 2. Vignette + Chromatic Aberration ──────────────────────────────────────

const VIGNETTE_FS = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform float uRadius;  // 0..1.5 vignette start distance (center-relative)
uniform float uSoftness;// 0..1 falloff width
uniform float uShift;   // 0..0.02 RGB radial shift amount
in vec2 vUV;
out vec4 outColor;
void main() {
  vec2 uv = vUV;
  vec2 d = uv - 0.5;
  float r2 = dot(d, d);

  // Chromatic aberration: sample R/B along the radial direction, G centered.
  vec2 ca = d * uShift * (1.0 + r2 * 6.0);
  vec4 col;
  col.r = texture(uTex, uv + ca).r;
  col.g = texture(uTex, uv).g;
  col.b = texture(uTex, uv - ca).b;
  col.a = texture(uTex, uv).a;

  // Vignette: smooth darkening beyond (radius - softness).
  float dist = length(d) * 1.41421356;
  float vig = 1.0 - smoothstep(max(0.0, uRadius - uSoftness), max(uRadius, 0.001), dist);
  col.rgb *= vig;

  outColor = col;
}`;

// ── 3. Box Blur (separable: horizontal pass + vertical pass) ────────────────

const BLUR_H_FS = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uRes;
uniform float uRadius; // 0..8 px
in vec2 vUV;
out vec4 outColor;
void main() {
  vec2 texel = 1.0 / uRes;
  vec4 sum = vec4(0.0);
  float wsum = 0.0;
  for (int i = -8; i <= 8; i++) {
    if (abs(float(i)) > uRadius + 0.5) continue;
    float w = 1.0; // box kernel
    sum += texture(uTex, vUV + vec2(float(i), 0.0) * texel) * w;
    wsum += w;
  }
  outColor = sum / max(wsum, 1.0);
}`;

const BLUR_V_FS = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uRes;
uniform float uRadius;
in vec2 vUV;
out vec4 outColor;
void main() {
  vec2 texel = 1.0 / uRes;
  vec4 sum = vec4(0.0);
  float wsum = 0.0;
  for (int i = -8; i <= 8; i++) {
    if (abs(float(i)) > uRadius + 0.5) continue;
    sum += texture(uTex, vUV + vec2(0.0, float(i)) * texel);
    wsum += 1.0;
  }
  outColor = sum / max(wsum, 1.0);
}`;

// ── Effect registry ─────────────────────────────────────────────────────────

export const EFFECTS: readonly EffectDef[] = [
  {
    id: 'grading',
    label: 'Color Grading',
    params: [
      { key: 'brightness', label: 'Brightness', min: -1, max: 1, step: 0.01 },
      { key: 'contrast', label: 'Contrast', min: 0, max: 2, step: 0.01 },
      { key: 'saturation', label: 'Saturation', min: 0, max: 2, step: 0.01 },
      { key: 'grayscale', label: 'Grayscale', min: 0, max: 1, step: 0.01 },
    ],
    passes: [
      { fragmentSrc: GRADING_FS },
    ],
  },
  {
    id: 'vignette',
    label: 'Vignette + Chromatic Aberration',
    params: [
      { key: 'radius', label: 'Radius', min: 0.1, max: 1.5, step: 0.01 },
      { key: 'softness', label: 'Softness', min: 0, max: 1, step: 0.01 },
      { key: 'shift', label: 'RGB Shift', min: 0, max: 0.02, step: 0.0001 },
    ],
    passes: [
      { fragmentSrc: VIGNETTE_FS },
    ],
  },
  {
    id: 'blur',
    label: 'Box Blur (separable)',
    params: [
      { key: 'radius', label: 'Radius (px)', min: 0, max: 8, step: 1 },
    ],
    passes: [
      { fragmentSrc: BLUR_H_FS },
      { fragmentSrc: BLUR_V_FS },
    ],
  },
];

export const EFFECT_QUAD_VS = QUAD_VS;

/** Uniform names each effect pass reads — the compositor uploads from params. */
export function effectUniformKeys(effectId: EffectShaderId): string[] {
  switch (effectId) {
    case 'grading': return ['uBrightness', 'uContrast', 'uSaturation', 'uGrayscale'];
    case 'vignette': return ['uRadius', 'uSoftness', 'uShift'];
    case 'blur': return ['uRadius'];
  }
}

/** Map clip effect params (named keys) → GL uniform values for a pass. */
export function applyEffectParams(
  gl: WebGL2RenderingContext,
  loc: (name: string) => WebGLUniformLocation | null,
  effectId: EffectShaderId,
  params: Record<string, number>,
): void {
  const set = (uniform: string, key: string): void => {
    const l = loc(uniform);
    if (l !== null && params[key] !== undefined) gl.uniform1f(l, params[key]);
  };
  switch (effectId) {
    case 'grading':
      set('uBrightness', 'brightness');
      set('uContrast', 'contrast');
      set('uSaturation', 'saturation');
      set('uGrayscale', 'grayscale');
      break;
    case 'vignette':
      set('uRadius', 'radius');
      set('uSoftness', 'softness');
      set('uShift', 'shift');
      break;
    case 'blur':
      set('uRadius', 'radius');
      break;
  }
}

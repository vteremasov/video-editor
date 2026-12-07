/**
 * WebGL2 multi-track compositor (spec §3 / §4 Phase 4).
 *
 * Per-frame pipeline:
 *   1. Clear the scene render target (canvas-sized FBO) to the background.
 *   2. For every active video clip, bottom-to-top by track Z:
 *        a. Render the source texture into ping-FBO A as a transformed quad
 *           (per-clip 3x3 matrix: fit-scale × user scale × rotation × offset,
 *           plus UV crop from the clip's trim/crop handles).
 *        b. Run the clip's enabled effect chain through PING-PONG FBOs —
 *           each pass reads one target and writes the other (blur = 2 passes).
 *        c. Blend the result into the scene target (alpha = clip opacity).
 *   3. Final pass: scene → default framebuffer with the OUTPUT VIEWPORT CROP
 *      applied as a projection remap of the sampling UVs (the spec's "camera
 *      projection matrix" option; stretch-crop semantics).
 *
 * All GL state lives here; the worker owns scheduling, this owns pixels.
 */

import type { RenderGraphSnapshot, ClipModel } from '../shared/editor-state';
import type { CachedFrame } from './decoder';
import { createProgram, Uniforms, createRenderTarget, resizeRenderTarget, deleteRenderTarget } from './glutil';
import type { RenderTarget } from './glutil';
import { EFFECTS, EFFECT_QUAD_VS, applyEffectParams } from './effects';

// ── Shaders ─────────────────────────────────────────────────────────────────

/** Per-clip textured quad: source-pixel corners → mat3 transform → NDC. */
const CLIP_VS = `#version 300 es
uniform mat3 uMat;        // source pixel space → canvas pixel space (y-down)
uniform vec4 uPixelToNdc; // (2/W, -2/H, -1, +1)
uniform vec2 uSrcSize;    // source texture size in pixels
uniform vec4 uUVRect;     // u0, v0(top), u1, v1(bottom) — clip crop
out vec2 vUV;
void main() {
  // Quad corners in SOURCE pixel space (y-down): (0,0) (sw,0) (0,sh) (sw,sh)
  vec2 corner = vec2(float(gl_VertexID & 1) * uSrcSize.x,
                     float((gl_VertexID >> 1) & 1) * uSrcSize.y);
  vec3 px = uMat * vec3(corner, 1.0);
  gl_Position = vec4(px.x * uPixelToNdc.x + uPixelToNdc.z,
                     px.y * uPixelToNdc.y + uPixelToNdc.w,
                     0.0, 1.0);
  // Image v=0 is the TOP row; corner bit1=0 is the top edge (pixel y-down).
  float fy = float((gl_VertexID >> 1) & 1);
  vUV = vec2(mix(uUVRect.x, uUVRect.z, float(gl_VertexID & 1)),
             mix(uUVRect.w, uUVRect.y, 1.0 - fy));
}`;

const CLIP_FS = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform float uOpacity;
in vec2 vUV;
out vec4 outColor;
void main() {
  vec4 tex = texture(uTex, vUV);
  outColor = vec4(tex.rgb, tex.a * uOpacity);
}`;

/** Plain fullscreen copy (effect ping-pong output → scene composite). */
const COPY_FS = `#version 300 es
precision highp float;
uniform sampler2D uTex;
in vec2 vUV;
out vec4 outColor;
void main() { outColor = texture(uTex, vUV); }`;

/** Final pass: scene → canvas with output-crop projection remap. */
const FINAL_FS = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec4 uCrop; // x, yTop, x1, yBottom — normalized, top-left origin (UI space)
in vec2 vUV;
out vec4 outColor;
void main() {
  // vUV.y=0 is the canvas BOTTOM; map it to the crop rect's bottom edge.
  vec2 uv = vec2(mix(uCrop.x, uCrop.z, vUV.x),
                 mix(uCrop.w, uCrop.y, vUV.y));
  outColor = texture(uTex, uv);
}`;

interface GLProgram {
  prog: WebGLProgram;
  uniforms: Uniforms;
}

export class Compositor {
  private sceneRT: RenderTarget;
  private pingA: RenderTarget;
  private pingB: RenderTarget;

  private clipProg: GLProgram;
  private copyProg: GLProgram;
  private finalProg: GLProgram;
  /** Lazily compiled effect-pass programs, keyed `${effectId}:${passIndex}`. */
  private effectProgs = new Map<string, GLProgram>();

  private width = 1;
  private height = 1;
  private disposed = false;

  constructor(private readonly gl: WebGL2RenderingContext) {
    this.sceneRT = createRenderTarget(gl, 1, 1);
    this.pingA = createRenderTarget(gl, 1, 1);
    this.pingB = createRenderTarget(gl, 1, 1);
    this.clipProg = makeProgram(gl, CLIP_VS, CLIP_FS);
    this.copyProg = makeProgram(gl, EFFECT_QUAD_VS, COPY_FS);
    this.finalProg = makeProgram(gl, EFFECT_QUAD_VS, FINAL_FS);
  }

  resize(width: number, height: number): void {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    if (w === this.width && h === this.height) return;
    this.width = w;
    this.height = h;
    resizeRenderTarget(this.gl, this.sceneRT, w, h);
    resizeRenderTarget(this.gl, this.pingA, w, h);
    resizeRenderTarget(this.gl, this.pingB, w, h);
  }

  /**
   * Render one frame. `frameAt(clip)` answers "which GPU texture shows for
   * this clip at the current playhead?" (decoder frame cache lookup).
   */
  render(graph: RenderGraphSnapshot, playheadSec: number, frameAt: (clip: ClipModel) => CachedFrame | null): void {
    if (this.disposed) return;
    const gl = this.gl;
    const W = this.width;
    const H = this.height;

    // ── 1. Scene clear ──
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneRT.fbo);
    gl.viewport(0, 0, W, H);
    gl.clearColor(0.035, 0.035, 0.045, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    // ── 2. Clips bottom-to-top by track Z ──
    const trackZ = new Map<string, number>();
    for (const t of graph.tracks) trackZ.set(t.id, t.z);

    const active = graph.clips
      .filter((c) => c.kind === 'video' && playheadSec >= c.timelineStart && playheadSec < clipEnd(c))
      .sort((a, b) => (trackZ.get(a.trackId) ?? 0) - (trackZ.get(b.trackId) ?? 0) || a.timelineStart - b.timelineStart);

    for (const clip of active) {
      const frame = frameAt(clip);
      if (!frame) continue;
      this.renderClip(clip, frame, W, H);
    }

    // ── 3. Final pass with output viewport crop ──
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, W, H);
    gl.disable(gl.BLEND);
    gl.useProgram(this.finalProg.prog);
    const fu = this.finalProg.uniforms;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.sceneRT.texture);
    gl.uniform1i(fu.loc('uTex'), 0);
    const crop = graph.outputCrop;
    gl.uniform4f(fu.loc('uCrop'), crop.x, crop.y, crop.x + crop.w, crop.y + crop.h);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  private renderClip(clip: ClipModel, frame: CachedFrame, W: number, H: number): void {
    const gl = this.gl;

    // ── a. Base draw into pingA (cleared transparent) ──
    let src = this.pingA;
    let dst = this.pingB;
    gl.bindFramebuffer(gl.FRAMEBUFFER, src.fbo);
    gl.viewport(0, 0, W, H);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.disable(gl.BLEND);

    gl.useProgram(this.clipProg.prog);
    const cu = this.clipProg.uniforms;

    // Fit-scale baseline × user scale.
    const fit = Math.min(W / frame.width, H / frame.height) * clip.scale;
    const rot = (clip.rotationDeg * Math.PI) / 180;
    // M = T(canvasCenter + offset) · R(rot) · S(fit) · T(-srcW/2, -srcH/2)
    // Composed column-major via glutil.mat3 helpers would need two multiplies;
    // build directly (2D affine, y-down pixel space):
    const c = Math.cos(rot) * fit;
    const s = Math.sin(rot) * fit;
    const tx = W / 2 + clip.x * (W / 2);
    const ty = H / 2 + clip.y * (H / 2);
    // px = R*S*(corner - srcCenter) + T
    const mat = new Float32Array([
      c, s, 0,          // column 0
      -s, c, 0,         // column 1
      tx - (c * frame.width) / 2 + (s * frame.height) / 2,
      ty - (s * frame.width) / 2 - (c * frame.height) / 2,
      1,
    ]);

    gl.uniformMatrix3fv(cu.loc('uMat'), false, mat);
    gl.uniform4f(cu.loc('uPixelToNdc'), 2 / W, -2 / H, -1, 1);
    gl.uniform2f(cu.loc('uSrcSize'), frame.width, frame.height);
    gl.uniform4f(
      cu.loc('uUVRect'),
      clip.cropL, clip.cropT, 1 - clip.cropR, 1 - clip.cropB,
    );
    gl.uniform1f(cu.loc('uOpacity'), clip.opacity);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, frame.texture);
    gl.uniform1i(cu.loc('uTex'), 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    // ── b. Effect chain through ping-pong FBOs ──
    for (const inst of clip.effects) {
      if (!inst.enabled) continue;
      const def = EFFECTS.find((e) => e.id === inst.shaderId);
      if (!def) continue;
      for (let p = 0; p < def.passes.length; p++) {
        const key = `${def.id}:${p}`;
        let prog = this.effectProgs.get(key);
        if (!prog) {
          prog = makeProgram(gl, EFFECT_QUAD_VS, def.passes[p].fragmentSrc);
          this.effectProgs.set(key, prog);
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
        gl.viewport(0, 0, W, H);
        gl.useProgram(prog.prog);
        const pu = prog.uniforms;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, src.texture);
        gl.uniform1i(pu.loc('uTex'), 0);
        gl.uniform2f(pu.loc('uRes'), W, H);
        applyEffectParams(gl, (n) => pu.loc(n), def.id, inst.params);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        // Swap ping-pong targets.
        const tmp = src; src = dst; dst = tmp;
      }
    }

    // ── c. Composite result into the scene (alpha blend) ──
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneRT.fbo);
    gl.viewport(0, 0, W, H);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(this.copyProg.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, src.texture);
    gl.uniform1i(this.copyProg.uniforms.loc('uTex'), 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.disable(gl.BLEND);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const gl = this.gl;
    deleteRenderTarget(gl, this.sceneRT);
    deleteRenderTarget(gl, this.pingA);
    deleteRenderTarget(gl, this.pingB);
    for (const p of this.effectProgs.values()) gl.deleteProgram(p.prog);
    this.effectProgs.clear();
    gl.deleteProgram(this.clipProg.prog);
    gl.deleteProgram(this.copyProg.prog);
    gl.deleteProgram(this.finalProg.prog);
  }
}

function makeProgram(gl: WebGL2RenderingContext, vs: string, fs: string): GLProgram {
  const prog = createProgram(gl, vs, fs);
  return { prog, uniforms: new Uniforms(gl, prog) };
}

function clipEnd(clip: ClipModel): number {
  return clip.timelineStart + Math.max(0, clip.outPoint - clip.inPoint);
}

/**
 * WebGL2 helpers shared by the compositor and effect passes (Phase 4).
 * Runs exclusively inside the Render Worker — never touches the Main Thread.
 */

export function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error('gl.createShader failed');
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error(`Shader compile failed: ${log}\n--- source ---\n${src}`);
  }
  return sh;
}

export function createProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  if (!prog) throw new Error('gl.createProgram failed');
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog);
    gl.deleteProgram(prog);
    throw new Error(`Program link failed: ${log}`);
  }
  return prog;
}

/** Uniform-location cache keyed per program. */
export class Uniforms {
  private readonly map = new Map<string, WebGLUniformLocation | null>();
  constructor(private readonly gl: WebGL2RenderingContext, private readonly prog: WebGLProgram) {}
  loc(name: string): WebGLUniformLocation | null {
    if (!this.map.has(name)) this.map.set(name, this.gl.getUniformLocation(this.prog, name));
    return this.map.get(name) ?? null;
  }
}

// ── Textures ────────────────────────────────────────────────────────────────

export interface GpuTexture {
  texture: WebGLTexture;
  width: number;
  height: number;
}

/** Create an empty RGBA8 sampling texture (linear filter, clamp to edge). */
export function createEmptyTexture(gl: WebGL2RenderingContext, width: number, height: number): WebGLTexture {
  const tex = gl.createTexture();
  if (!tex) throw new Error('gl.createTexture failed');
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.bindTexture(gl.TEXTURE_2D, null);
  return tex;
}

/**
 * Zero-extra-copy VideoFrame → GPU upload (spec §2.3). The caller MUST
 * frame.close() immediately after this returns — the texture owns the pixels.
 */
export function uploadVideoFrame(
  gl: WebGL2RenderingContext,
  frame: VideoFrame,
  tex: WebGLTexture | null,
): GpuTexture | null {
  try {
    const t = tex ?? gl.createTexture();
    if (!t) return null;
    gl.bindTexture(gl.TEXTURE_2D, t);
    // VideoFrame is a TexImageSource — Chrome uploads without an intermediate copy.
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
    return { texture: t, width: frame.displayWidth || frame.codedWidth, height: frame.displayHeight || frame.codedHeight };
  } catch {
    return null;
  }
}

// ── Framebuffers (ping-pong effect chain, Phase 4) ─────────────────────────

export interface RenderTarget {
  fbo: WebGLFramebuffer;
  texture: WebGLTexture;
  width: number;
  height: number;
}

export function createRenderTarget(gl: WebGL2RenderingContext, width: number, height: number): RenderTarget {
  const texture = createEmptyTexture(gl, width, height);
  const fbo = gl.createFramebuffer();
  if (!fbo) throw new Error('gl.createFramebuffer failed');
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
  const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  if (status !== gl.FRAMEBUFFER_COMPLETE) throw new Error(`Incomplete framebuffer: 0x${status.toString(16)}`);
  return { fbo, texture, width, height };
}

export function resizeRenderTarget(gl: WebGL2RenderingContext, rt: RenderTarget, width: number, height: number): void {
  if (rt.width === width && rt.height === height) return;
  rt.width = width;
  rt.height = height;
  gl.bindTexture(gl.TEXTURE_2D, rt.texture);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.bindTexture(gl.TEXTURE_2D, null);
}

export function deleteRenderTarget(gl: WebGL2RenderingContext, rt: RenderTarget): void {
  gl.deleteFramebuffer(rt.fbo);
  gl.deleteTexture(rt.texture);
}

// ── 3x3 matrix math (clip transform uniform, spec §3) ──────────────────────
// Row-major mat3 stored as a Float32Array(9), applied to column vectors:
//   out = M * v  with  v = (x, y, 1)

export type Mat3 = Float32Array;

export function mat3Identity(): Mat3 {
  const m = new Float32Array(9);
  m[0] = m[4] = m[8] = 1;
  return m;
}

/** Translate * Scale * Rotate about the origin, then translate by (tx, ty).
 *  Stored COLUMN-major (uniformMatrix3fv layout): m[col*3 + row]. */
export function mat3Compose(tx: number, ty: number, sx: number, sy: number, rotRad: number): Mat3 {
  const c = Math.cos(rotRad);
  const s = Math.sin(rotRad);
  const out = new Float32Array(9);
  // column 0 — M * (1,0,0)
  out[0] = c * sx; out[1] = s * sx; out[2] = 0;
  // column 1 — M * (0,1,0)
  out[3] = -s * sy; out[4] = c * sy; out[5] = 0;
  // column 2 — translation
  out[6] = tx; out[7] = ty; out[8] = 1;
  return out;
}

export function mat3Multiply(a: Mat3, b: Mat3): Mat3 {
  const out = new Float32Array(9);
  for (let col = 0; col < 3; col++) {
    for (let row = 0; row < 3; row++) {
      let sum = 0;
      for (let k = 0; k < 3; k++) sum += a[k * 3 + row] * b[col * 3 + k];
      out[col * 3 + row] = sum;
    }
  }
  return out;
}

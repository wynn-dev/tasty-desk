// One WebGL2 context for all Vol Surface panels of a window. Browsers cap live
// contexts (16 in Chromium) and drop the oldest, so panels share a detached
// canvas: each draws its scene there and copies the pixels into its own 2D
// canvas in the same task. The context exists only while a panel holds it.

import { IV_RAMP } from '@shared/options'
import type { Camera } from './camera'
import { palette } from './palette'

/** Floats per vertex / instance in the buffers below. */
export const SHEET_STRIDE = 8 // x y z, nx ny nz, ramp position, CELL
export const LINE_STRIDE = 13 // from xyz, to xyz, rgba, width px, dash phase from/to (0: solid)
export const DOT_STRIDE = 9 // xyz, rgba, diameter px, hollow

export interface Scene {
  /** new arrays when the content changes: an unchanged array is not uploaded again */
  sheet: Float32Array
  /** contour lines per ramp unit */
  contours: number
  lines: Float32Array
  /** the selection's lines: these also show, faintly, through what covers them */
  over: Float32Array
  dots: Float32Array
}

const PROJECT = `
uniform vec4 uTurn;
uniform vec4 uEye;
uniform vec4 uSize;
vec4 proj(vec3 p) {
  float x = p.x * uTurn.x + p.z * uTurn.y;
  float z = -p.x * uTurn.y + p.z * uTurn.x;
  float y = p.y * uTurn.z - z * uTurn.w;
  float d = p.y * uTurn.w + z * uTurn.z;
  float w = 1.0 - d / uEye.w;
  return vec4((2.0 * uEye.x / uSize.x - 1.0) * w + 2.0 * uEye.z * x / uSize.x,
              (1.0 - 2.0 * uEye.y / uSize.y) * w + 2.0 * uEye.z * y / uSize.y,
              uSize.z * w + uSize.w, w);
}`

const SHEET_VS = `#version 300 es
precision highp float;
${PROJECT}
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aNormal;
layout(location=2) in float aU;
layout(location=3) in float aCell;
out vec3 vNormal;
out float vU;
flat out float vCell;
void main() { gl_Position = proj(aPos); vNormal = aNormal; vU = aU; vCell = aCell; }`

const SHEET_FS = `#version 300 es
precision highp float;
uniform vec3 uRamp[${IV_RAMP.length}];
uniform float uContours;
uniform vec3 uDark;
uniform vec3 uGap;
uniform float uDpr;
in vec3 vNormal;
in float vU;
flat in float vCell;
out vec4 color;
vec3 ramp(float u) {
  float x = clamp(u, 0.0, 1.0) * float(${IV_RAMP.length - 1});
  int i = int(min(floor(x), float(${IV_RAMP.length - 2})));
  return mix(uRamp[i], uRamp[i + 1], x - float(i));
}
void main() {
  // light only bends the tone a little: the ramp carries the value
  float light = 0.82 + 0.18 * abs(dot(normalize(vNormal), normalize(vec3(-0.35, 0.86, 0.36))));
  vec3 c = ramp(vU) * light * 0.94;
  float f = vU * uContours;
  float d = abs(fract(f - 0.5) - 0.5) / max(fwidth(f), 1e-5);
  c = mix(c, uDark, 0.42 * (1.0 - smoothstep(0.5 * uDpr, 1.1 * uDpr, d)));
  if (vCell > 0.5) {
    // not quoted (hole): sparse hatch, open in between. stale: dense hatch the other way.
    bool stale = vCell > 1.5;
    float s = stale ? gl_FragCoord.x - gl_FragCoord.y : gl_FragCoord.x + gl_FragCoord.y;
    float gap = (stale ? 4.0 : 7.0) * uDpr;
    float on = mod(s, gap);
    if (on > (stale ? 2.0 : 1.4) * uDpr) { if (!stale) discard; c = uGap; }
    else c *= 0.8;
  }
  color = vec4(c, 1.0);
}`

const LINE_VS = `#version 300 es
precision highp float;
${PROJECT}
layout(location=0) in vec3 aFrom;
layout(location=1) in vec3 aTo;
layout(location=2) in vec4 aColor;
layout(location=3) in vec3 aStyle;
uniform float uDpr;
out vec4 vColor;
out float vDash;
out float vEdge;
out float vHalf;
void main() {
  vec2 corner = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1) * 2.0 - 1.0);
  vec4 a = proj(aFrom);
  vec4 b = proj(aTo);
  vec2 dir = (b.xy / b.w - a.xy / a.w) * uSize.xy;
  float len = length(dir);
  dir = len > 1e-4 ? dir / len : vec2(1.0, 0.0);
  float halfW = aStyle.x * uDpr * 0.5 + 0.75;
  vec4 p = mix(a, b, corner.x);
  vec2 off = vec2(-dir.y, dir.x) * corner.y * halfW + dir * (corner.x * 2.0 - 1.0) * aStyle.x * uDpr * 0.35;
  p.xy += off * 2.0 / uSize.xy * p.w;
  p.z -= 0.0035 * p.w;
  gl_Position = p;
  vColor = aColor;
  vDash = mix(aStyle.y, aStyle.z, corner.x);
  vEdge = corner.y * halfW;
  vHalf = aStyle.x * uDpr * 0.5;
}`

const LINE_FS = `#version 300 es
precision highp float;
uniform float uFade;
in vec4 vColor;
in float vDash;
in float vEdge;
in float vHalf;
out vec4 color;
void main() {
  if (vDash > 0.0 && fract(vDash) > 0.55) discard;
  float a = vColor.a * uFade * clamp(vHalf + 0.5 - abs(vEdge), 0.0, 1.0);
  color = vec4(vColor.rgb * a, a);
}`

const DOT_VS = `#version 300 es
precision highp float;
${PROJECT}
layout(location=0) in vec3 aPos;
layout(location=1) in vec4 aColor;
layout(location=2) in vec2 aStyle;
uniform float uDpr;
out vec4 vColor;
out vec2 vAt;
flat out float vR;
flat out float vHollow;
void main() {
  vec2 corner = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1)) * 2.0 - 1.0;
  vR = aStyle.x * uDpr * 0.5;
  vAt = corner * (vR + 2.0 * uDpr);
  vec4 p = proj(aPos);
  p.xy += vAt * 2.0 / uSize.xy * p.w;
  p.z -= 0.006 * p.w;
  gl_Position = p;
  vColor = aColor;
  vHollow = aStyle.y;
}`

const DOT_FS = `#version 300 es
precision highp float;
uniform float uDpr;
uniform vec3 uRim;
in vec4 vColor;
in vec2 vAt;
flat in float vR;
flat in float vHollow;
out vec4 color;
void main() {
  float r = length(vAt);
  // a rim in the tone of the room keeps a dot readable on every tone of the sheet
  float rim = clamp(vR + 1.1 * uDpr + 0.5 - r, 0.0, 1.0);
  float body = clamp(vR + 0.5 - r, 0.0, 1.0);
  if (vHollow > 0.5) body *= clamp(r - (vR - 1.3 * uDpr) + 0.5, 0.0, 1.0);
  float a = max(rim, body) * vColor.a;
  if (a < 0.02) discard;
  color = vec4(mix(uRim, vColor.rgb, body) * a, a);
}`

interface Pass {
  program: WebGLProgram
  vao: WebGLVertexArrayObject
  buffer: WebGLBuffer
  uniforms: Record<string, WebGLUniformLocation | null>
  /** the array in the buffer */
  held?: Float32Array
}

class Renderer {
  readonly canvas = document.createElement('canvas')
  private gl: WebGL2RenderingContext
  private passes?: { sheet: Pass; lines: Pass; over: Pass; dots: Pass }
  readonly waiting = new Set<() => void>()

  constructor() {
    const gl = this.canvas.getContext('webgl2', { alpha: true, antialias: true, depth: true, premultipliedAlpha: true, powerPreference: 'low-power' })
    if (!gl) throw new Error('WebGL 2 is not available')
    this.gl = gl
    this.canvas.addEventListener('webglcontextlost', this.onLost)
    this.canvas.addEventListener('webglcontextrestored', this.onRestored)
    this.passes = this.build()
  }

  private onLost = (e: Event) => {
    e.preventDefault() // ask for a restore
    this.passes = undefined
  }
  private onRestored = () => {
    this.passes = this.build()
    for (const f of this.waiting) f()
  }

  private pass(vs: string, fs: string, stride: number, sizes: number[], instanced: boolean, uniforms: string[]): Pass {
    const gl = this.gl
    const program = gl.createProgram()!
    for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
      const s = gl.createShader(type)!
      gl.shaderSource(s, src)
      gl.compileShader(s)
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(`Shader: ${gl.getShaderInfoLog(s)}`)
      gl.attachShader(program, s)
      gl.deleteShader(s)
    }
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(`Shader link: ${gl.getProgramInfoLog(program)}`)
    const vao = gl.createVertexArray()!
    const buffer = gl.createBuffer()!
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    let at = 0
    sizes.forEach((n, i) => {
      gl.enableVertexAttribArray(i)
      gl.vertexAttribPointer(i, n, gl.FLOAT, false, stride * 4, at * 4)
      if (instanced) gl.vertexAttribDivisor(i, 1)
      at += n
    })
    gl.bindVertexArray(null)
    return { program, vao, buffer, uniforms: Object.fromEntries(['uTurn', 'uEye', 'uSize', 'uDpr', ...uniforms].map((u) => [u, gl.getUniformLocation(program, u)])) }
  }

  private build() {
    return {
      sheet: this.pass(SHEET_VS, SHEET_FS, SHEET_STRIDE, [3, 3, 1, 1], false, ['uRamp', 'uContours', 'uDark', 'uGap']),
      lines: this.pass(LINE_VS, LINE_FS, LINE_STRIDE, [3, 3, 4, 3], true, ['uFade']),
      over: this.pass(LINE_VS, LINE_FS, LINE_STRIDE, [3, 3, 4, 3], true, ['uFade']),
      dots: this.pass(DOT_VS, DOT_FS, DOT_STRIDE, [3, 4, 2], true, ['uRim'])
    }
  }

  /** Draw a scene and copy it over `ctx` (whose transform is CSS pixels). False while the context is lost. */
  draw(ctx: CanvasRenderingContext2D, scene: Scene, cam: Camera, w: number, h: number): boolean {
    const gl = this.gl
    const p = this.passes
    const look = palette()
    if (!p || gl.isContextLost()) return false
    const dpr = ctx.canvas.width / w
    const pw = ctx.canvas.width
    const ph = ctx.canvas.height
    // Grow only: panels of different sizes share the canvas without reallocating it on every draw.
    if (this.canvas.width < pw) this.canvas.width = pw
    if (this.canvas.height < ph) this.canvas.height = ph
    gl.viewport(0, 0, pw, ph)
    gl.disable(gl.SCISSOR_TEST)
    gl.clearColor(0, 0, 0, 0)
    gl.enable(gl.DEPTH_TEST)
    gl.depthMask(true)
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)

    // depth: a + b / w runs from -1 (nearest) to 1 (farthest) over the scene
    const near = 1 - (cam.radius * 1.02) / cam.eye
    const far = 1 + (cam.radius * 1.02) / cam.eye
    const b = 2 / (1 / far - 1 / near)
    const a = 1 - b / far
    const use = (x: Pass, data: Float32Array) => {
      gl.useProgram(x.program)
      gl.bindVertexArray(x.vao)
      if (x.held !== data) {
        gl.bindBuffer(gl.ARRAY_BUFFER, x.buffer)
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW)
        x.held = data
      }
      gl.uniform4f(x.uniforms.uTurn, cam.cosY, cam.sinY, cam.cosP, cam.sinP)
      gl.uniform4f(x.uniforms.uEye, cam.cx * dpr, cam.cy * dpr, cam.scale * dpr, cam.eye)
      gl.uniform4f(x.uniforms.uSize, pw, ph, a, b)
      gl.uniform1f(x.uniforms.uDpr, dpr)
    }

    if (scene.sheet.length) {
      use(p.sheet, scene.sheet)
      gl.uniform3fv(p.sheet.uniforms.uRamp, look.ramp.flatMap((c) => c.map((v) => v / 255)))
      gl.uniform1f(p.sheet.uniforms.uContours, scene.contours)
      gl.uniform3f(p.sheet.uniforms.uDark, ...look.dark)
      gl.uniform3f(p.sheet.uniforms.uGap, ...look.gap)
      gl.drawArrays(gl.TRIANGLES, 0, scene.sheet.length / SHEET_STRIDE)
    }
    gl.depthMask(false)
    const strokes = (x: Pass, data: Float32Array, behind: boolean) => {
      if (!data.length) return
      use(x, data)
      const n = data.length / LINE_STRIDE
      gl.depthFunc(gl.LEQUAL)
      gl.uniform1f(x.uniforms.uFade, 1)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n)
      if (behind) {
        gl.depthFunc(gl.GREATER)
        gl.uniform1f(x.uniforms.uFade, 0.3)
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n)
        gl.depthFunc(gl.LEQUAL)
      }
    }
    strokes(p.lines, scene.lines, false)
    strokes(p.over, scene.over, true)
    if (scene.dots.length) {
      use(p.dots, scene.dots)
      gl.uniform3f(p.dots.uniforms.uRim, ...look.rim)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, scene.dots.length / DOT_STRIDE)
    }
    gl.depthMask(true)
    gl.bindVertexArray(null)
    // The scene sits in the lower left of the shared canvas.
    ctx.drawImage(this.canvas, 0, this.canvas.height - ph, pw, ph, 0, 0, w, h)
    return !gl.isContextLost()
  }

  destroy() {
    this.canvas.removeEventListener('webglcontextlost', this.onLost)
    this.canvas.removeEventListener('webglcontextrestored', this.onRestored)
    const gl = this.gl
    for (const p of Object.values(this.passes ?? {})) {
      gl.deleteProgram(p.program)
      gl.deleteVertexArray(p.vao)
      gl.deleteBuffer(p.buffer)
    }
    this.passes = undefined
    // Free the context now instead of whenever the canvas is collected.
    gl.getExtension('WEBGL_lose_context')?.loseContext()
    this.canvas.width = this.canvas.height = 0
  }
}

let shared: Renderer | undefined
let holders = 0

/** A panel's hold on the shared context. `redraw` is called when a lost context is back. */
export class GlHold {
  private released = false
  constructor(private redraw: () => void) {
    shared ??= new Renderer()
    holders++
    shared.waiting.add(redraw)
  }
  draw(ctx: CanvasRenderingContext2D, scene: Scene, cam: Camera, w: number, h: number): boolean {
    return !this.released && !!shared && shared.draw(ctx, scene, cam, w, h)
  }
  release() {
    if (this.released) return
    this.released = true
    shared?.waiting.delete(this.redraw)
    if (--holders === 0) {
      shared?.destroy()
      shared = undefined
    }
  }
}

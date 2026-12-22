import {
  DISPLAY_MAX_SURFACE_DIM,
  DisplayPixelFormat,
  DisplayShmError,
  DisplayShmErrorCode,
  type DisplayPackedRect,
  type DisplayRect,
  type DisplayShmFrame,
} from "./protocol.js"
import { BYTES_PER_PIXEL, SoftwareTexture, softwareState } from "./shm-software-backend.js"

const FULLSCREEN_TRIANGLE_VERTS = 3
const MIN_SCRATCH_DIM = 1

const VERTEX_SHADER_SOURCE = `#version 300 es
void main() {
  vec2 pos = vec2(
    gl_VertexID == 1 ? 3.0 : -1.0,
    gl_VertexID == 2 ? -3.0 : 1.0
  );
  gl_Position = vec4(pos, 0.0, 1.0);
}
`

const FRAGMENT_SHADER_SOURCE = `#version 300 es
precision highp float;
uniform sampler2D u_tex;
uniform int u_height;
uniform int u_forceOpaque;
out vec4 outColor;
void main() {
  ivec2 coord = ivec2(int(gl_FragCoord.x), u_height - 1 - int(gl_FragCoord.y));
  vec4 bgra = texelFetch(u_tex, coord, 0);
  float alpha = u_forceOpaque != 0 ? 1.0 : bgra.a;
  outColor = vec4(bgra.b, bgra.g, bgra.r, alpha);
}
`

const GL_UNIFORM = Object.freeze({
  texture: "u_tex",
  height: "u_height",
  forceOpaque: "u_forceOpaque",
} as const)

export interface PixelMemoryAccount {
  readonly used: number
  readonly limit: number
  reserve(bytes: number, protectedSurfaceId?: number): void
  release(bytes: number): void
}

export interface ShmPresenterOptions {
  readonly memory: PixelMemoryAccount
  readonly createCanvas?: (width: number, height: number) => OffscreenCanvas
}

type Scratch = GlState | ReturnType<typeof softwareState>
type Texture = ReturnType<typeof createGlTexture> | SoftwareTexture

interface RetainedTexture {
  readonly texture: Texture
  width: number
  height: number
  format: DisplayPixelFormat
  bytes: number
  validBase: boolean
  version: number
}

interface GlState {
  readonly canvas: OffscreenCanvas
  readonly gl: WebGL2RenderingContext
  readonly program: WebGLProgram
  readonly vao: WebGLVertexArrayObject | null
  readonly uTex: WebGLUniformLocation | null
  readonly uHeight: WebGLUniformLocation | null
  readonly uForceOpaque: WebGLUniformLocation | null
  scratchBytes: number
}

interface ClippedRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly dx: number
  readonly dy: number
}

/** One worker scratch canvas and one budgeted, versioned partial-update base per surface. */
export class ShmPresenter {
  readonly #memory: PixelMemoryAccount
  readonly #createCanvas: (width: number, height: number) => OffscreenCanvas
  readonly #textures = new Map<number, RetainedTexture>()
  #scratch: Scratch | undefined
  #preparingFrame = false
  #uploads = 0
  #partialUploads = 0
  #draws = 0
  #evictions = 0
  #nextVersion = 1

  constructor(options: ShmPresenterOptions) {
    this.#memory = options.memory
    this.#createCanvas =
      options.createCanvas ?? ((width, height) => new OffscreenCanvas(width, height))
  }

  get textureCount(): number {
    return this.#textures.size
  }

  get textureBytes(): number {
    let total = 0
    for (const entry of this.#textures.values()) total += entry.bytes
    return total
  }

  get scratchBytes(): number {
    return this.#scratch?.scratchBytes ?? 0
  }

  snapshot() {
    return {
      shmTexturesLive: this.#textures.size,
      shmTextureBytes: this.textureBytes,
      shmScratchBytes: this.scratchBytes,
      shmUploads: this.#uploads,
      shmPartialUploads: this.#partialUploads,
      shmDraws: this.#draws,
      shmEvictions: this.#evictions,
    }
  }

  textureVersion(surfaceId: number): number {
    return this.#textures.get(surfaceId)?.version ?? 0
  }

  render(
    surfaceId: number,
    frame: DisplayShmFrame,
    options?: { readonly requireComplete?: boolean },
  ): ImageBitmap {
    validateDimensions(frame.width, frame.height)
    validateFormat(frame.format)
    validateFrameData(frame)
    if (this.#scratch?.gl?.isContextLost()) this.#resetLostContext()
    const hasValidBase = !options?.requireComplete && this.#hasValidBase(surfaceId, frame)
    if (!hasValidBase && !isCompleteFrame(frame)) {
      throw new DisplayShmError(
        DisplayShmErrorCode.fullRefreshRequired,
        "Full frame upload required: missing or invalidated retained base",
      )
    }
    const state = this.#ensureScratch(frame.width, frame.height, surfaceId)
    // reserve() can synchronously reclaim the last texture before the new one exists.
    this.#preparingFrame = true
    let entry: RetainedTexture
    try {
      this.#resizeScratch(state, frame.width, frame.height, surfaceId)
      entry = this.#prepareTexture(state, surfaceId, frame, hasValidBase)
    } finally {
      this.#preparingFrame = false
      if (this.#textures.size === 0) this.#shrinkScratchToMinimum()
    }
    this.#touchLru(surfaceId, entry)
    try {
      if (entry.texture.gl) drawGl(entry.texture, frame)
      else entry.texture.draw()
      this.#draws++
      return state.canvas.transferToImageBitmap()
    } catch (error) {
      this.invalidateSurface(surfaceId)
      throw error
    }
  }

  /** Drop any retained texture so rejected or canceled pixels cannot leak into later partial updates. */
  invalidateSurface(surfaceId: number): void {
    this.releaseSurface(surfaceId)
  }

  /** Re-export an already-retained valid SHM base without modifying texture state or crashing on limits. */
  reexport(surfaceId: number, width: number, height: number): ImageBitmap | null {
    const state = this.#scratch
    if (!state) return null
    if (state.gl?.isContextLost()) {
      this.#resetLostContext()
      return null
    }
    const entry = this.#textures.get(surfaceId)
    if (!entry || !entry.validBase || entry.width !== width || entry.height !== height) {
      return null
    }
    return this.#drawRetained(state, surfaceId, entry)
  }

  #drawRetained(state: Scratch, surfaceId: number, entry: RetainedTexture): ImageBitmap | null {
    try {
      this.#resizeForReexport(state, entry.width, entry.height, surfaceId)
      if (this.#textures.get(surfaceId) !== entry) return null
      if (entry.texture.gl) drawGl(entry.texture, entry)
      else entry.texture.draw()
      this.#draws++
      const bitmap = state.canvas.transferToImageBitmap()
      if (bitmap.width > 0 && bitmap.height > 0) return bitmap
      bitmap.close()
      return null
    } catch {
      if (this.#scratch === state && state.gl?.isContextLost()) this.#resetLostContext()
      return null
    }
  }

  #resizeForReexport(state: Scratch, width: number, height: number, surfaceId: number): void {
    this.#preparingFrame = true
    try {
      this.#resizeScratch(state, width, height, surfaceId)
    } finally {
      this.#preparingFrame = false
      if (this.#textures.size === 0) this.#shrinkScratchToMinimum()
    }
  }

  #hasValidBase(surfaceId: number, frame: DisplayShmFrame): boolean {
    const existing = this.#textures.get(surfaceId)
    return (
      existing !== undefined &&
      existing.validBase &&
      existing.width === frame.width &&
      existing.height === frame.height &&
      existing.format === frame.format
    )
  }

  /** Reclaim retained textures from LRU surfaces other than `protectedSurfaceId`. */
  reclaim(neededBytes: number, protectedSurfaceId?: number): number {
    let freed = 0
    for (const [id, entry] of Array.from(this.#textures)) {
      if (freed >= neededBytes) break
      if (id === protectedSurfaceId) continue
      this.#deleteTextureEntry(id, entry)
      this.#evictions++
      freed += entry.bytes
    }
    if (freed < neededBytes && this.#textures.size === 0) freed += this.#shrinkScratchToMinimum()
    return freed
  }

  releaseSurface(surfaceId: number): void {
    const entry = this.#textures.get(surfaceId)
    if (!entry) return
    this.#deleteTextureEntry(surfaceId, entry)
    if (this.#textures.size === 0) this.#shrinkScratchToMinimum()
  }

  dispose(): void {
    for (const [id, entry] of Array.from(this.#textures)) this.#deleteTextureEntry(id, entry)
    if (!this.#scratch) return
    const state = this.#scratch
    this.#scratch = undefined
    if (state.gl) {
      if (state.vao) state.gl.deleteVertexArray(state.vao)
      state.gl.deleteProgram(state.program)
    }
    this.#memory.release(state.scratchBytes)
  }

  #deleteTextureEntry(surfaceId: number, entry: RetainedTexture): void {
    this.#textures.delete(surfaceId)
    const texture = entry.texture
    if (texture.gl && !texture.gl.isContextLost()) texture.gl.deleteTexture(texture.handle)
    this.#memory.release(entry.bytes)
  }

  #shrinkScratchToMinimum(): number {
    const state = this.#scratch
    if (!state || this.#preparingFrame) return 0
    const minBytes = MIN_SCRATCH_DIM * MIN_SCRATCH_DIM * BYTES_PER_PIXEL
    if (state.scratchBytes <= minBytes) return 0
    const freed = state.scratchBytes - minBytes
    state.canvas.width = MIN_SCRATCH_DIM
    state.canvas.height = MIN_SCRATCH_DIM
    state.scratchBytes = minBytes
    this.#memory.release(freed)
    return freed
  }

  #ensureScratch(width: number, height: number, surfaceId: number): Scratch {
    if (this.#scratch) return this.#scratch
    const scratchBytes = width * height * BYTES_PER_PIXEL
    this.#memory.reserve(scratchBytes, surfaceId)
    try {
      const canvas = this.#createCanvas(width, height)
      const gl = canvas.getContext("webgl2", {
        alpha: true,
        premultipliedAlpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
      })
      this.#scratch = gl
        ? initializeGlState(canvas, gl, scratchBytes)
        : softwareState(canvas, scratchBytes)
      return this.#scratch
    } catch (error) {
      this.#memory.release(scratchBytes)
      throw error
    }
  }

  #resetLostContext(): void {
    for (const [id, entry] of Array.from(this.#textures)) {
      this.#textures.delete(id)
      this.#memory.release(entry.bytes)
    }
    if (this.#scratch) {
      this.#memory.release(this.#scratch.scratchBytes)
      this.#scratch = undefined
    }
  }

  #resizeScratch(state: Scratch, width: number, height: number, surfaceId: number): void {
    const nextBytes = width * height * BYTES_PER_PIXEL
    if (
      state.canvas.width === width &&
      state.canvas.height === height &&
      state.scratchBytes === nextBytes
    )
      return
    const growth = nextBytes - state.scratchBytes
    if (growth > 0) this.#memory.reserve(growth, surfaceId)
    try {
      state.canvas.width = width
      state.canvas.height = height
    } catch (error) {
      if (growth > 0) this.#memory.release(growth)
      throw error
    }
    if (growth < 0) this.#memory.release(-growth)
    state.scratchBytes = nextBytes
  }

  #prepareTexture(
    state: Scratch,
    surfaceId: number,
    frame: DisplayShmFrame,
    hasValidBase: boolean,
  ): RetainedTexture {
    const entry = this.#textures.get(surfaceId) ?? this.#createTextureEntry(state, surfaceId, frame)
    const resized = entry.width !== frame.width || entry.height !== frame.height
    if (resized) this.#resizeTextureAccount(entry, frame.width, frame.height, surfaceId)
    const texture = entry.texture
    const gl = texture.gl
    try {
      if (gl) bindForUpload(gl, texture.handle)
      else if (resized) texture.resize(frame.width, frame.height)
      this.#uploadPixels(texture, frame, !hasValidBase)
      entry.format = frame.format
      entry.validBase = true
      entry.version = this.#nextVersion++
    } catch (error) {
      this.#deleteTextureEntry(surfaceId, entry)
      throw error
    } finally {
      if (gl) {
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0)
        gl.bindTexture(gl.TEXTURE_2D, null)
      }
    }
    return entry
  }

  #createTextureEntry(state: Scratch, surfaceId: number, frame: DisplayShmFrame): RetainedTexture {
    const { width, height, format } = frame
    const bytes = width * height * BYTES_PER_PIXEL
    this.#memory.reserve(bytes, surfaceId)
    let texture: Texture
    try {
      texture = state.gl
        ? createGlTexture(state)
        : new SoftwareTexture(state.context, width, height)
    } catch (error) {
      this.#memory.release(bytes)
      throw error
    }
    const entry = { texture, width, height, format, bytes, validBase: false, version: 0 }
    this.#textures.set(surfaceId, entry)
    return entry
  }

  #resizeTextureAccount(
    entry: RetainedTexture,
    width: number,
    height: number,
    surfaceId: number,
  ): void {
    const nextBytes = width * height * BYTES_PER_PIXEL
    if (nextBytes > entry.bytes) {
      this.#memory.reserve(nextBytes - entry.bytes, surfaceId)
    } else if (nextBytes < entry.bytes) {
      this.#memory.release(entry.bytes - nextBytes)
    }
    entry.width = width
    entry.height = height
    entry.bytes = nextBytes
  }

  #uploadPixels(texture: Texture, frame: DisplayShmFrame, fullAllocate: boolean): void {
    if (frame.packedRects !== undefined) {
      this.#uploadPackedRects(texture, frame, fullAllocate)
      return
    }
    const { width, height, pixels, damage } = frame
    const stride = frame.stride ?? width * BYTES_PER_PIXEL
    if (fullAllocate || !damage) {
      if (texture.gl) uploadFullFrame(texture.gl, width, height, stride, pixels)
      else texture.upload(frame, stride, 0, { x: 0, y: 0, width, height })
      this.#uploads++
      return
    }
    for (const rect of damage) {
      const span = resolveDamageRect(width, height, stride, pixels.byteLength, rect)
      if (!span) continue
      uploadRect(texture, frame, stride, span)
      this.#partialUploads++
    }
  }

  #uploadPackedRects(texture: Texture, frame: DisplayShmFrame, fullAllocate: boolean): void {
    const { width, height, pixels } = frame
    if (fullAllocate) {
      if (texture.gl) allocateGlStorage(texture.gl, width, height)
      this.#uploads++
    }
    for (const rect of frame.packedRects ?? []) {
      const span = resolvePackedRect(width, height, pixels.byteLength, rect)
      if (span) uploadRect(texture, frame, rect.stride, span)
      this.#partialUploads++
    }
  }

  #touchLru(surfaceId: number, entry: RetainedTexture): void {
    this.#textures.delete(surfaceId)
    this.#textures.set(surfaceId, entry)
  }
}

function createGlTexture(state: GlState) {
  const gl = state.gl
  const handle = gl.createTexture()
  if (!handle) throw new Error("WebGL2 texture allocation failed")
  gl.bindTexture(gl.TEXTURE_2D, handle)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.bindTexture(gl.TEXTURE_2D, null)
  return { gl, handle, state }
}

function bindForUpload(gl: WebGL2RenderingContext, handle: WebGLTexture): void {
  gl.bindTexture(gl.TEXTURE_2D, handle)
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0)
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0)
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, BYTES_PER_PIXEL)
}

function allocateGlStorage(gl: WebGL2RenderingContext, width: number, height: number): void {
  gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
}

function drawGl(
  { gl, state, handle }: ReturnType<typeof createGlTexture>,
  frame: Pick<DisplayShmFrame, "width" | "height" | "format">,
): void {
  gl.viewport(0, 0, frame.width, frame.height)
  gl.disable(gl.BLEND)
  gl.useProgram(state.program)
  gl.activeTexture(gl.TEXTURE0)
  gl.bindTexture(gl.TEXTURE_2D, handle)
  gl.uniform1i(state.uTex, 0)
  gl.uniform1i(state.uHeight, frame.height)
  gl.uniform1i(state.uForceOpaque, frame.format === DisplayPixelFormat.Xrgb8888 ? 1 : 0)
  if (state.vao) gl.bindVertexArray(state.vao)
  gl.drawArrays(gl.TRIANGLES, 0, FULLSCREEN_TRIANGLE_VERTS)
  if (state.vao) gl.bindVertexArray(null)
  gl.bindTexture(gl.TEXTURE_2D, null)
}

function initializeGlState(
  canvas: OffscreenCanvas,
  gl: WebGL2RenderingContext,
  scratchBytes: number,
): GlState {
  gl.disable(gl.BLEND)
  gl.disable(gl.DEPTH_TEST)
  gl.disable(gl.CULL_FACE)
  gl.disable(gl.SCISSOR_TEST)
  const vertex = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SOURCE)
  let fragment: WebGLShader | undefined
  let program: WebGLProgram | null = null
  try {
    fragment = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SOURCE)
    program = gl.createProgram()
    if (!program) throw new Error("WebGL2 program allocation failed")
    gl.attachShader(program, vertex)
    gl.attachShader(program, fragment)
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program) ?? "unknown link error"
      throw new Error(`WebGL2 program link failed: ${log}`)
    }
    gl.deleteShader(vertex)
    gl.deleteShader(fragment)
    const vao = gl.createVertexArray()
    return {
      canvas,
      gl,
      program,
      vao,
      uTex: gl.getUniformLocation(program, GL_UNIFORM.texture),
      uHeight: gl.getUniformLocation(program, GL_UNIFORM.height),
      uForceOpaque: gl.getUniformLocation(program, GL_UNIFORM.forceOpaque),
      scratchBytes,
    }
  } catch (error) {
    gl.deleteShader(vertex)
    if (fragment) gl.deleteShader(fragment)
    if (program) gl.deleteProgram(program)
    throw error
  }
}

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type)
  if (!shader) throw new Error("WebGL2 shader allocation failed")
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader
  const log = gl.getShaderInfoLog(shader) ?? "unknown compile error"
  gl.deleteShader(shader)
  throw new Error(`WebGL2 shader compile failed: ${log}`)
}

function uploadFullFrame(
  gl: WebGL2RenderingContext,
  width: number,
  height: number,
  stride: number,
  pixels: ArrayBuffer,
): void {
  const neededBytes = (height - 1) * stride + width * BYTES_PER_PIXEL
  validateBufferSpan(pixels.byteLength, 0, neededBytes)
  gl.pixelStorei(
    gl.UNPACK_ROW_LENGTH,
    stride === width * BYTES_PER_PIXEL ? 0 : stride / BYTES_PER_PIXEL,
  )
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA8,
    width,
    height,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    new Uint8Array(pixels, 0, neededBytes),
  )
}

function uploadRect(
  texture: Texture,
  frame: DisplayShmFrame,
  stride: number,
  span: RectSpan,
): void {
  if (!texture.gl) {
    texture.upload(frame, stride, span.startByte, span.clipped)
    return
  }
  const gl = texture.gl
  gl.pixelStorei(
    gl.UNPACK_ROW_LENGTH,
    stride === span.clipped.width * BYTES_PER_PIXEL ? 0 : stride / BYTES_PER_PIXEL,
  )
  gl.texSubImage2D(
    gl.TEXTURE_2D,
    0,
    span.clipped.x,
    span.clipped.y,
    span.clipped.width,
    span.clipped.height,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    new Uint8Array(frame.pixels, span.startByte, span.neededBytes),
  )
}

function clipRect(
  rect: DisplayRect,
  surfaceWidth: number,
  surfaceHeight: number,
): ClippedRect | undefined {
  if (
    !Number.isInteger(rect.x) ||
    !Number.isInteger(rect.y) ||
    !Number.isInteger(rect.width) ||
    !Number.isInteger(rect.height)
  )
    throw new RangeError("Invalid damage rect")
  if (rect.width <= 0 || rect.height <= 0) return undefined
  const x0 = Math.max(0, rect.x)
  const y0 = Math.max(0, rect.y)
  const x1 = Math.min(surfaceWidth, rect.x + rect.width)
  const y1 = Math.min(surfaceHeight, rect.y + rect.height)
  if (x1 <= x0 || y1 <= y0) return undefined
  return {
    x: x0,
    y: y0,
    width: x1 - x0,
    height: y1 - y0,
    dx: x0 - rect.x,
    dy: y0 - rect.y,
  }
}

export function validateDimensions(width: number, height: number): void {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > DISPLAY_MAX_SURFACE_DIM ||
    height > DISPLAY_MAX_SURFACE_DIM
  )
    throw new RangeError("Invalid or excessive SHM surface dimensions")
}

function validateFormat(format: DisplayPixelFormat): void {
  if (format !== DisplayPixelFormat.Xrgb8888 && format !== DisplayPixelFormat.Argb8888)
    throw new RangeError("Unsupported SHM pixel format")
}

function validateStride(stride: number, width: number): void {
  if (
    !Number.isSafeInteger(stride) ||
    stride < width * BYTES_PER_PIXEL ||
    stride % BYTES_PER_PIXEL !== 0
  )
    throw new RangeError("Invalid SHM row stride")
}

function validateBufferSpan(byteLength: number, offset: number, length: number): void {
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    offset < 0 ||
    length < 0 ||
    offset > byteLength ||
    length > byteLength - offset
  )
    throw new RangeError("SHM pixel buffer too small for frame geometry")
}

interface RectSpan {
  readonly clipped: ClippedRect
  readonly startByte: number
  readonly neededBytes: number
}

export function validateFrameData(frame: DisplayShmFrame): void {
  if (frame.packedRects !== undefined) {
    for (const rect of frame.packedRects) {
      resolvePackedRect(frame.width, frame.height, frame.pixels.byteLength, rect)
    }
    return
  }
  const stride = frame.stride ?? frame.width * BYTES_PER_PIXEL
  validateStride(stride, frame.width)
  if (!frame.damage) {
    const neededBytes = (frame.height - 1) * stride + frame.width * BYTES_PER_PIXEL
    validateBufferSpan(frame.pixels.byteLength, 0, neededBytes)
    return
  }
  for (const rect of frame.damage) {
    resolveDamageRect(frame.width, frame.height, stride, frame.pixels.byteLength, rect)
  }
}

function resolveDamageRect(
  surfaceWidth: number,
  surfaceHeight: number,
  stride: number,
  byteLength: number,
  rect: DisplayRect,
): RectSpan | undefined {
  const clipped = clipRect(rect, surfaceWidth, surfaceHeight)
  if (!clipped) return undefined
  const startByte = clipped.y * stride + clipped.x * BYTES_PER_PIXEL
  const neededBytes = (clipped.height - 1) * stride + clipped.width * BYTES_PER_PIXEL
  validateBufferSpan(byteLength, startByte, neededBytes)
  return { clipped, startByte, neededBytes }
}

function resolvePackedRect(
  surfaceWidth: number,
  surfaceHeight: number,
  byteLength: number,
  rect: DisplayPackedRect,
): RectSpan | undefined {
  if (!Number.isInteger(rect.width) || !Number.isInteger(rect.height))
    throw new RangeError("Invalid packed rect dimensions")
  if (rect.width <= 0 || rect.height <= 0) return undefined
  validateStride(rect.stride, rect.width)
  if (!Number.isSafeInteger(rect.byteOffset) || rect.byteOffset < 0)
    throw new RangeError("Invalid packed rect byteOffset")
  const clipped = clipRect(rect, surfaceWidth, surfaceHeight)
  if (!clipped) return undefined
  const startByte = rect.byteOffset + clipped.dy * rect.stride + clipped.dx * BYTES_PER_PIXEL
  const neededBytes = (clipped.height - 1) * rect.stride + clipped.width * BYTES_PER_PIXEL
  validateBufferSpan(byteLength, startByte, neededBytes)
  return { clipped, startByte, neededBytes }
}

export function isCompleteFrame(frame: DisplayShmFrame): boolean {
  if (frame.packedRects !== undefined) {
    return coversSurface(frame.packedRects, frame.width, frame.height)
  }
  if (frame.damage === undefined) return true
  return coversSurface(frame.damage, frame.width, frame.height)
}

function coversSurface(rects: readonly DisplayRect[], width: number, height: number): boolean {
  for (const rect of rects) {
    if (rect.width <= 0 || rect.height <= 0) continue
    if (
      rect.x <= 0 &&
      rect.y <= 0 &&
      rect.x + rect.width >= width &&
      rect.y + rect.height >= height
    )
      return true
  }
  return false
}

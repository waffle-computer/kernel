import type { DisplayShmFrame } from "../../../browser/display/protocol.js"
import type {
  DisplayServiceReply,
  DisplayServiceRequest,
  ServiceBootstrap,
} from "../../../browser/display/service-protocol.js"
import { DisplayService, type DisplayServiceOptions } from "../../../browser/display/service.js"
import { attachServiceAccess } from "../../../browser/display/service-readers.js"

interface MockGlCall {
  readonly op: string
  readonly args: readonly unknown[]
}

interface MockBitmap {
  readonly id: number
  readonly width: number
  readonly height: number
  closed: boolean
  close(): void
}

export function createMockWebGl2Factory() {
  const calls: MockGlCall[] = []
  const deletedTextures: object[] = []
  const bitmaps: MockBitmap[] = []
  let canvasesCreated = 0
  let nextTexture = 1
  let nextBitmap = 1
  let contextLost = false
  const uniformValues = new Map<string, number>()

  const createCanvas = (width: number, height: number): OffscreenCanvas => {
    canvasesCreated++
    const canvasState = { width, height }
    const gl = {
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      BLEND: 0x0be2,
      DEPTH_TEST: 0x0b71,
      CULL_FACE: 0x0b44,
      SCISSOR_TEST: 0x0c11,
      TEXTURE_2D: 0x0de1,
      TEXTURE0: 0x84c0,
      TEXTURE_MIN_FILTER: 0x2801,
      TEXTURE_MAG_FILTER: 0x2800,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
      NEAREST: 0x2600,
      CLAMP_TO_EDGE: 0x812f,
      UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
      UNPACK_FLIP_Y_WEBGL: 0x9240,
      UNPACK_ALIGNMENT: 0x0cf5,
      UNPACK_ROW_LENGTH: 0x0cf2,
      RGBA8: 0x8058,
      RGBA: 0x1908,
      UNSIGNED_BYTE: 0x1401,
      TRIANGLES: 0x0004,
      isContextLost: () => contextLost,
      disable(cap: number) {
        calls.push({ op: "disable", args: [cap] })
      },
      createShader: (type: number) => ({ type }),
      shaderSource() {},
      compileShader() {},
      getShaderParameter: () => true,
      getShaderInfoLog: () => "",
      deleteShader() {},
      createProgram: () => ({ program: true }),
      attachShader() {},
      linkProgram() {},
      getProgramParameter: () => true,
      getProgramInfoLog: () => "",
      deleteProgram(program: object) {
        calls.push({ op: "deleteProgram", args: [program] })
      },
      createVertexArray: () => ({ vao: true }),
      bindVertexArray() {},
      deleteVertexArray(vao: object) {
        calls.push({ op: "deleteVertexArray", args: [vao] })
      },
      getUniformLocation: (_program: object, name: string) => name,
      createTexture() {
        const tex = { textureId: nextTexture++ }
        calls.push({ op: "createTexture", args: [tex.textureId] })
        return tex
      },
      deleteTexture(tex: object) {
        deletedTextures.push(tex)
        calls.push({ op: "deleteTexture", args: [tex] })
      },
      bindTexture(target: number, tex: object | null) {
        calls.push({ op: "bindTexture", args: [target, tex] })
      },
      texParameteri() {},
      pixelStorei(pname: number, param: number) {
        calls.push({ op: "pixelStorei", args: [pname, param] })
      },
      texImage2D(
        target: number,
        level: number,
        internalFormat: number,
        w: number,
        h: number,
        border: number,
        format: number,
        type: number,
        data: Uint8Array | null,
      ) {
        calls.push({
          op: "texImage2D",
          args: [target, level, internalFormat, w, h, border, format, type, data?.byteLength ?? 0],
        })
      },
      texSubImage2D(
        target: number,
        level: number,
        x: number,
        y: number,
        w: number,
        h: number,
        format: number,
        type: number,
        data: Uint8Array,
      ) {
        calls.push({
          op: "texSubImage2D",
          args: [target, level, x, y, w, h, format, type, data.byteLength, Array.from(data)],
        })
      },
      viewport(x: number, y: number, w: number, h: number) {
        calls.push({ op: "viewport", args: [x, y, w, h] })
      },
      useProgram() {},
      activeTexture() {},
      uniform1i(location: string, value: number) {
        uniformValues.set(location, value)
        calls.push({ op: "uniform1i", args: [location, value] })
      },
      drawArrays(mode: number, first: number, count: number) {
        calls.push({ op: "drawArrays", args: [mode, first, count] })
      },
    }
    return {
      get width() {
        return canvasState.width
      },
      set width(value: number) {
        canvasState.width = value
      },
      get height() {
        return canvasState.height
      },
      set height(value: number) {
        canvasState.height = value
      },
      getContext(kind: string, options?: unknown) {
        calls.push({ op: "getContext", args: [kind, options] })
        return kind === "webgl2" ? gl : null
      },
      transferToImageBitmap() {
        const bitmap: MockBitmap = {
          id: nextBitmap++,
          width: canvasState.width,
          height: canvasState.height,
          closed: false,
          close() {
            bitmap.closed = true
          },
        }
        bitmaps.push(bitmap)
        calls.push({ op: "transferToImageBitmap", args: [bitmap.id, bitmap.width, bitmap.height] })
        return bitmap as unknown as ImageBitmap
      },
    } as unknown as OffscreenCanvas
  }

  return {
    createCanvas,
    calls,
    deletedTextures,
    bitmaps,
    uniformValues,
    canvasesCreated: () => canvasesCreated,
    setContextLost: (lost: boolean) => {
      contextLost = lost
    },
  }
}

export interface ExtractedMockBitmap {
  readonly sourceId: number
  readonly sourceBitmap: ImageBitmap | null
  width: number
  height: number
  closed: boolean
  close(): void
}

export function createVisibleOffscreen(
  id: number,
  options: {
    readonly events?: string[]
    readonly onTransfer?: (bitmap: ImageBitmap | null) => void
    readonly onTransferToImageBitmap?: (current: ImageBitmap | null) => ImageBitmap
    readonly onGetContext?: (kind: string) => ImageBitmapRenderingContext | null | undefined
    readonly onResize?: (axis: "w" | "h", value: number) => void
  } = {},
): {
  readonly canvas: OffscreenCanvas
  readonly transfers: (ImageBitmap | null)[]
  readonly dimensions: () => { width: number; height: number }
  readonly transferToImageBitmapCalls: () => number
  readonly currentBitmap: () => ImageBitmap | null
} {
  let width = 1
  let height = 1
  let current: ImageBitmap | null = null
  let extractCalls = 0
  const transfers: (ImageBitmap | null)[] = []
  const canvas = {
    get width() {
      return width
    },
    set width(value: number) {
      options.onResize?.("w", value)
      width = value
      options.events?.push(`resize-w:${id}:${value}`)
    },
    get height() {
      return height
    },
    set height(value: number) {
      options.onResize?.("h", value)
      height = value
      options.events?.push(`resize-h:${id}:${value}`)
    },
    getContext(kind: string) {
      if (options.onGetContext) {
        const overridden = options.onGetContext(kind)
        if (overridden !== undefined) return overridden
      }
      if (kind !== "bitmaprenderer") return null
      return {
        transferFromImageBitmap(bitmap: ImageBitmap | null) {
          options.onTransfer?.(bitmap)
          transfers.push(bitmap)
          current = bitmap
          options.events?.push(bitmap === null ? `clear:${id}` : `install:${id}`)
        },
      }
    },
    transferToImageBitmap() {
      extractCalls++
      options.events?.push(`extract:${id}`)
      const prev = current
      if (options.onTransferToImageBitmap) {
        const extracted = options.onTransferToImageBitmap(prev)
        current = null
        return extracted
      }
      current = null
      const extracted: ExtractedMockBitmap = {
        sourceId: id,
        sourceBitmap: prev,
        width: prev ? prev.width || width : 0,
        height: prev ? prev.height || height : 0,
        closed: false,
        close() {
          extracted.closed = true
        },
      }
      return extracted as unknown as ImageBitmap
    },
  } as unknown as OffscreenCanvas
  return {
    canvas,
    transfers,
    dimensions: () => ({ width, height }),
    transferToImageBitmapCalls: () => extractCalls,
    currentBitmap: () => current,
  }
}

export function makeShmFrame(
  width: number,
  height: number,
  format: DisplayShmFrame["format"],
  fill: readonly [number, number, number, number] = [0x11, 0x22, 0x33, 0xff],
  extra: Partial<DisplayShmFrame> = {},
): DisplayShmFrame {
  const stride = extra.stride ?? width * 4
  const buffer = new ArrayBuffer(stride * height)
  const bytes = new Uint8Array(buffer)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = y * stride + x * 4
      bytes[offset] = fill[0]
      bytes[offset + 1] = fill[1]
      bytes[offset + 2] = fill[2]
      bytes[offset + 3] = fill[3]
    }
  }
  return { width, height, format, stride, pixels: buffer, ...extra }
}

export function replaceGlobal(cleanups: (() => unknown)[], name: string, value: unknown): void {
  const original = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  cleanups.push(() => {
    if (original) Object.defineProperty(globalThis, name, original)
    else Reflect.deleteProperty(globalThis, name)
  })
}

export function mockDomEnvironment(cleanups: (() => unknown)[]) {
  replaceGlobal(cleanups, "document", {
    visibilityState: "visible",
    hasFocus: () => true,
    addEventListener() {},
    removeEventListener() {},
  })
  replaceGlobal(cleanups, "ResizeObserver", undefined)
  const rafCallbacks: (() => void)[] = []
  let nextFrame = 1
  replaceGlobal(cleanups, "requestAnimationFrame", (callback: () => void) => {
    rafCallbacks.push(callback)
    return nextFrame++
  })
  replaceGlobal(cleanups, "cancelAnimationFrame", () => {
    rafCallbacks.length = 0
  })
  const flushRaf = () => {
    const batch = rafCallbacks.splice(0)
    for (const callback of batch) callback()
  }
  return { rafCallbacks, flushRaf }
}

export function installMockOffscreenCanvas(cleanups: (() => unknown)[]): void {
  class MockOffscreenCanvas {
    width: number
    height: number
    constructor(width: number, height: number) {
      this.width = width
      this.height = height
    }
    getContext() {
      return {
        canvas: this,
        clearRect() {},
        drawImage() {},
        putImageData() {},
        getImageData: () => ({}),
        createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      }
    }
  }
  replaceGlobal(cleanups, "OffscreenCanvas", MockOffscreenCanvas)
}

export function mockHtmlCanvas(offscreen: OffscreenCanvas): HTMLCanvasElement {
  let overrideDocument: Document | null | undefined
  let hasOverrideDocument = false
  return {
    tagName: "CANVAS",
    width: 1,
    height: 1,
    get ownerDocument() {
      return hasOverrideDocument ? overrideDocument : globalThis.document
    },
    set ownerDocument(value: Document | null | undefined) {
      hasOverrideDocument = true
      overrideDocument = value
    },
    transferControlToOffscreen: () => offscreen,
  } as unknown as HTMLCanvasElement
}

export function createInProcessDisplayWorker(
  serviceOptions: Omit<DisplayServiceOptions, "access">,
  events?: string[],
) {
  let service: DisplayService | undefined
  let readerGate: SharedArrayBuffer | undefined
  let terminates = 0
  let onerrorCalls = 0
  const replies: DisplayServiceReply[] = []
  const workerRef: {
    onerror: (() => void) | null
    onmessageerror: (() => void) | null
    onmessage: ((event: MessageEvent<DisplayServiceReply>) => void) | null
    postMessage(message: DisplayServiceRequest | ServiceBootstrap): void
    terminate(): void
  } = {
    onerror: null,
    onmessageerror: null,
    onmessage: null,
    postMessage(message) {
      if (message.type === "bootstrap") {
        readerGate = message.readers
        service = new DisplayService(
          (reply) => {
            replies.push(reply)
            events?.push(`reply:${reply.type}`)
            workerRef.onmessage?.(new MessageEvent("message", { data: reply }))
          },
          {
            access: attachServiceAccess(message.readers),
            ...serviceOptions,
          },
        )
        return
      }
      events?.push(`req:${message.type}`)
      try {
        service!.receive(message)
      } catch {
        onerrorCalls++
        workerRef.onerror?.()
      }
    },
    terminate() {
      terminates++
      events?.push("terminate")
      void service?.dispose()
    },
  }
  return {
    worker: workerRef as unknown as Worker,
    service: () => service,
    readerGate: () => readerGate,
    terminates: () => terminates,
    onerrorCalls: () => onerrorCalls,
    replies,
  }
}

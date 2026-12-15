import { objectFreeze } from "../../proc/intrinsics/core.js"
import { EINVAL, ENOMEM, EPIPE } from "../../core/control/errno.js"

/** Pre-shared single-connection backing allocated once for an admitted threaded GPU process. */
export interface SharedGraphicsBacking {
  readonly id: number
  readonly control: SharedArrayBuffer
  readonly commands: SharedArrayBuffer
  readonly replies: SharedArrayBuffer
  readonly arena: SharedArrayBuffer
  /** Separate 64-byte SAB guarding full-import reader exclusion in `runtime_gpu.completions()`. */
  readonly readerControl: SharedArrayBuffer
}

/** Cloneable launch authority. Never supplied by a guest or inherited by its children. */
export interface GraphicsConnection {
  readonly port: MessagePort
  readonly gpu: boolean
  /** Eligible command images receive one private primary and no direct window list. */
  readonly primary?: true
  /** Launch-wide revocation remains observable before any open message is delivered. */
  readonly revocation: SharedArrayBuffer
  readonly surfaces: readonly { readonly id: number; readonly info: SharedArrayBuffer }[]
  readonly commandBytes: number
  readonly completionBytes: number
  /** Present only for admitted threaded GPU processes; shared across every thread Worker of the epoch. */
  readonly shared?: SharedGraphicsBacking
}
export interface GraphicsGrant {
  readonly connection: GraphicsConnection
  /** Logical revocation is synchronous; retirement joins readers and healthy service cleanup. */
  dispose(): void
  retired(): Promise<void>
}
/** The `type` of each message a guest posts on its graphics connection port. */
export const GraphicsMessage = objectFreeze({ OPEN: "open", CLOSE: "close" } as const)

export interface GraphicsOpen {
  readonly type: typeof GraphicsMessage.OPEN
  readonly id: number
  readonly control: SharedArrayBuffer
  readonly commands: SharedArrayBuffer
  readonly replies: SharedArrayBuffer
  readonly arena: SharedArrayBuffer
}

/** Int32 cells of `GraphicsConnection.revocation`; the page sets the flag once and never clears it. */
export const GrantRevocation = Object.freeze({
  flag: 0,
  /** Value stored in `flag` once the grant is revoked. */
  revoked: 1,
})

/** Int32 cells of `GraphicsOpen.control`. */
export const OpenControl = Object.freeze({
  /** 0 while opening, `OpenStatus.open` once serving, then a negative errno. */
  status: 0,
  /** Terminal reason selected by whichever side closes first. */
  reason: 1,
  /** Atomic open-arbitration state for a threaded process's pre-shared connection. */
  claim: 2,
})
export const OpenStatus = Object.freeze({ pending: 0, open: 1 })
export const OpenClaim = Object.freeze({
  unopened: 0,
  opening: 1,
  open: 2,
  closed: 3,
  failed: 4,
})
/** Byte length of `GraphicsOpen.control`. */
export const OPEN_CONTROL_BYTES = 64
/** Byte length of `SharedGraphicsBacking.readerControl`. */
export const READER_CONTROL_BYTES = 64
/** Int32 cells of `SharedGraphicsBacking.readerControl`. */
export const ReaderControl = Object.freeze({ lock: 0 })
export const ReaderLock = Object.freeze({ free: 0, held: 1 })
/** Single connection id assigned to a threaded process's pre-shared graphics connection. */
export const SHARED_GRAPHICS_CONNECTION_ID = 1
/** Live graphics connections any one owner admits; each holds two rings and a 1 MiB payload arena. */
export const GPU_CONNECTION_LIMIT = 8
/** Active WebGPU surface bindings tracked by the GPU service. */
export const GPU_SURFACE_LIMIT = 16
/** Software display surfaces admitted per image owner. */
export const DISPLAY_IMAGE_SURFACE_LIMIT = 32
/** Total display surfaces admitted per runtime. */
export const DISPLAY_SURFACE_LIMIT = 64
/** Maximum width or height in pixels for a display surface. */
export const DISPLAY_MAX_SURFACE_DIM = 4096
/** Default runtime-wide pixel memory ceiling in bytes for retained software surfaces, scratch, and staged frames. */
export const DISPLAY_PIXEL_MEMORY_LIMIT = 256 * 1024 * 1024

/** Pixel formats accepted by the display worker's software presenter. */
export const DisplayPixelFormat = objectFreeze({
  Xrgb8888: "xrgb8888",
  Argb8888: "argb8888",
} as const)
export type DisplayPixelFormat = (typeof DisplayPixelFormat)[keyof typeof DisplayPixelFormat]

/** Structured error codes reported for software SHM presentation and revision failures. */
export const DisplayShmErrorCode = objectFreeze({
  fullRefreshRequired: "full-refresh-required",
  invalidFrame: "invalid-frame",
  pixelMemoryLimit: "pixel-memory-limit",
  surfaceUnavailable: "surface-unavailable",
  internal: "internal",
} as const)
export type DisplayShmErrorCode = (typeof DisplayShmErrorCode)[keyof typeof DisplayShmErrorCode]

export class DisplayShmError extends Error {
  readonly code: DisplayShmErrorCode
  constructor(code: DisplayShmErrorCode, message: string) {
    super(message)
    this.name = "DisplayShmError"
    this.code = code
  }
}

export interface DisplayRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface DisplayPackedRect extends DisplayRect {
  readonly byteOffset: number
  readonly stride: number
}

export interface DisplayShmFrame {
  readonly width: number
  readonly height: number
  readonly format: DisplayPixelFormat
  readonly pixels: ArrayBuffer
  readonly stride?: number
  readonly damage?: readonly DisplayRect[]
  readonly packedRects?: readonly DisplayPackedRect[]
}

/** Int32 cells of a surface's published info; `version` is a seqlock (odd while writing). */
export const SurfaceInfoCell = Object.freeze({
  version: 0,
  width: 1,
  height: 2,
  scale: 3,
  flags: 4,
})
export const SURFACE_INFO_VERSION_STEP = 1
/** Bits of `SurfaceInfoCell.flags`. */
export const SurfaceFlag = Object.freeze({ visible: 1, focused: 2 })

/** Terminal reasons: one nonzero u32 selected once per connection, shared by the page and service. */
export const GPU_TERMINAL = Object.freeze({
  closed: 1,
  protocol: 2,
  resource: 3,
  revoked: 4,
  service: 5,
})
/** Negative errnos an open reports: resource exhaustion, a terminal reason, or an invalid request. */
export const GPU_ERRNO = Object.freeze({
  resource: -ENOMEM,
  terminal: -EPIPE,
  /** Malformed or over-limit open request. */
  invalid: -EINVAL,
})

/** Bytes before a record ring's data; the page owner sizes ring backings from it. */
export const RECORD_RING_HEADER_BYTES = 64
/** Int32 cell indexes of a record ring header that the page owner must also write. */
export const RING_PUBLICATION_WORD = 0
export const RING_WAKE_CELL = 4

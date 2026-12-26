import { objectFreeze } from "../../proc/intrinsics/core.js"
import { EINVAL, ENOMEM, EPIPE } from "../../core/control/errno.js"

/** The memory of one connection to the graphics card. */
export interface GraphicsOpen {
  readonly id: number
  readonly control: SharedArrayBuffer
  readonly commands: SharedArrayBuffer
  readonly replies: SharedArrayBuffer
  readonly arena: SharedArrayBuffer
}

/** Int32 cells of a grant's revocation; the page sets the flag once and never clears it. */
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
  /** Atomic open-arbitration state for a threaded process's pre-shared media connection. */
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
/** Byte length of the memory that keeps a second thread from reading the same replies. */
export const READER_CONTROL_BYTES = 64
/** Int32 cells of that memory. */
export const ReaderControl = Object.freeze({ lock: 0 })
export const ReaderLock = Object.freeze({ free: 0, held: 1 })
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

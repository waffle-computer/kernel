import type { DisplayShmErrorCode, DisplayShmFrame, GraphicsOpen } from "./protocol.js"

/** `type` discriminator of every message between the page owner and the display service Worker. */
export const ServiceMessageType = {
  bootstrap: "bootstrap",
  open: "open",
  close: "close",
  revoke: "revoke",
  tick: "tick",
  dispose: "dispose",
  disposed: "disposed",
  surfaceRegister: "surface-register",
  surfaceAttach: "surface-attach",
  surfaceUnmap: "surface-unmap",
  surfaceDispose: "surface-dispose",
  surfaceRetained: "surface-retained",
  shmPresent: "shm-present",
  shmPresented: "shm-presented",
  shmPresentFailed: "shm-present-failed",
  shmStage: "shm-stage",
  latch: "latch",
  retirementFailed: "retirement-failed",
  retired: "retired",
  closed: "closed",
  revisionReady: "revision-ready",
  revisionFailed: "revision-failed",
  revisionLatched: "revision-latched",
} as const
type MessageType = typeof ServiceMessageType

export interface ServiceSurface {
  readonly id: number
  readonly canvas?: OffscreenCanvas
}

export interface ServiceShmUpdate {
  readonly id: number
  readonly frame: DisplayShmFrame
}

export interface DisplayFrameListener {
  onFrameTick(): void
}

/** Scoped visible-surface presentation contract handed from Display to GPU replay. */
export interface DisplayPresentationTarget {
  isLive(id: number): boolean
  present(id: number, bitmap: ImageBitmap, width: number, height: number): void
  registerFrameListener(id: number, listener: DisplayFrameListener): () => void
  registerCleanupHook(id: number, cleanup: () => void): () => void
}

export type DisplayServiceRequest =
  | {
      readonly type: MessageType["open"]
      readonly grant: number
      readonly open: GraphicsOpen
      readonly surfaces: readonly ServiceSurface[]
    }
  | { readonly type: MessageType["close"]; readonly grant: number; readonly id: number }
  | { readonly type: MessageType["revoke"]; readonly grant: number }
  | { readonly type: MessageType["tick"] }
  | { readonly type: MessageType["dispose"] }
  | {
      readonly type: MessageType["surfaceRegister"]
      readonly id: number
      readonly imageId?: number
    }
  | {
      readonly type: MessageType["surfaceAttach"]
      readonly surfaces: readonly ServiceSurface[]
    }
  | { readonly type: MessageType["surfaceUnmap"]; readonly id: number }
  | { readonly type: MessageType["surfaceDispose"]; readonly id: number }
  | {
      readonly type: MessageType["shmPresent"]
      readonly id: number
      readonly frame: DisplayShmFrame
      readonly requestId?: number
    }
  | {
      readonly type: MessageType["shmStage"]
      readonly group: number
      readonly revision: number
      readonly updates: readonly ServiceShmUpdate[]
    }
  | { readonly type: MessageType["latch"]; readonly group: number; readonly revision: number }

export type DisplayServiceReply =
  | { readonly type: MessageType["retirementFailed"]; readonly grant: number }
  | { readonly type: MessageType["retired"]; readonly grant: number }
  | { readonly type: MessageType["closed"]; readonly grant: number; readonly id: number }
  | { readonly type: MessageType["disposed"]; readonly failed?: boolean }
  | {
      readonly type: MessageType["surfaceRetained"]
      readonly id: number
      readonly imageId?: number
    }
  | {
      readonly type: MessageType["shmPresented"]
      readonly id: number
      readonly requestId: number
    }
  | {
      readonly type: MessageType["shmPresentFailed"]
      readonly id: number
      readonly requestId?: number
      readonly code: DisplayShmErrorCode
      readonly message: string
    }
  | {
      readonly type: MessageType["revisionReady"]
      readonly group: number
      readonly revision: number
    }
  | {
      readonly type: MessageType["revisionFailed"]
      readonly group: number
      readonly revision: number
      readonly message: string
      readonly code?: DisplayShmErrorCode
    }
  | {
      readonly type: MessageType["revisionLatched"]
      readonly group: number
      readonly revision: number
    }

export interface ServiceBootstrap {
  readonly type: MessageType["bootstrap"]
  readonly readers: SharedArrayBuffer
  readonly incarnation: number
}

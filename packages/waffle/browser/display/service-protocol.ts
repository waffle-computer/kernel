import type { OutputRequest, OutputReceipt } from "./shm-output.js"
import type { DisplayShmErrorCode, DisplayShmFrame, GraphicsOpen } from "./protocol.js"

/** `type` discriminator of every message between the page owner and the display service Worker. */
export const ServiceMessageType = Object.freeze({
  output: "shm-output",
  bootstrap: "bootstrap",
  gpuBind: "gpu-bind",
  gpuUnbind: "gpu-unbind",
  gpuCommit: "gpu-commit",
  gpuAbandon: "gpu-abandon",
  gpuResult: "gpu-result",
  gpuOpened: "gpu-opened",
  open: "open",
  close: "close",
  revoke: "revoke",
  tick: "tick",
  dispose: "dispose",
  disposed: "disposed",
  surfaceRegister: "surface-register",
  surfaceAttach: "surface-attach",
  surfaceUnmap: "surface-unmap",
  surfaceRebind: "surface-rebind",
  surfaceRebound: "surface-rebound",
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
} as const)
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
  cancel(): void
}

/** Scoped visible-surface presentation contract handed from Display to GPU replay. */
export interface DisplayPresentationTarget {
  isLive(id: number): boolean
  /** Display memory of the image on screen, which stays there until the next one is published. */
  visibleBytes(id: number): number
  /** `painter` owns the picture once it is published. */
  stage(
    id: number,
    bitmap: ImageBitmap,
    width: number,
    height: number,
    painter: object,
  ): StagedGpuBitmap
  /** Clears the surface if it still shows a picture of `painter`. */
  wipe(id: number, painter: object): void
  registerFrameListener(id: number, listener: DisplayFrameListener): () => void
  registerCleanupHook(id: number, cleanup: () => void): () => void
}

export interface StagedGpuBitmap {
  publish(): void
  discard(): void
}

export interface GpuBindingKey {
  readonly grant: number
  readonly connection: number
  readonly id: number
  readonly binding: number
  readonly resizeGeneration: number
}
export type GpuBindingOperation =
  | { readonly type: MessageType["gpuBind"] | MessageType["gpuUnbind"] }
  | {
      readonly type: MessageType["gpuCommit"] | MessageType["gpuAbandon"]
      readonly ticket: number
    }

export type GpuBindingRequest = GpuBindingKey & { readonly requestId: number } & GpuBindingOperation

export type DisplayServiceRequest =
  | { readonly type: MessageType["output"]; readonly request: OutputRequest }
  | GpuBindingRequest
  | {
      readonly type: MessageType["open"]
      readonly grant: number
      readonly open: GraphicsOpen
      readonly primary?: boolean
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
  | {
      readonly type: MessageType["surfaceRebind"]
      readonly id: number
      readonly requestId: number
      readonly canvas: OffscreenCanvas
    }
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
  | { readonly type: MessageType["output"]; readonly receipt: OutputReceipt }
  | { readonly type: MessageType["gpuResult"]; readonly requestId: number; readonly ok: boolean }
  | { readonly type: MessageType["gpuOpened"]; readonly grant: number; readonly id: number }
  | { readonly type: MessageType["retirementFailed"]; readonly grant: number }
  | { readonly type: MessageType["retired"]; readonly grant: number }
  | { readonly type: MessageType["closed"]; readonly grant: number; readonly id: number }
  | {
      readonly type: MessageType["disposed"]
      readonly failed?: boolean
      readonly clearDeadline?: number
    }
  | {
      readonly type: MessageType["surfaceRetained"]
      readonly id: number
      readonly imageId?: number
    }
  | {
      readonly type: MessageType["surfaceRebound"]
      readonly id: number
      readonly requestId: number
      readonly ok: boolean
      readonly republished: boolean
      readonly retainedLost: boolean
      readonly message?: string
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

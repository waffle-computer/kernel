import type { DisplayShmFrame, DisplayShmErrorCode } from "./protocol.js"

/** Software content has no DOM or graphics binding. Its identity belongs to one output. */
export interface ShmImage {
  readonly id: number
}
export interface ShmPlacement {
  readonly image: ShmImage
  readonly x: number
  readonly y: number
}

export interface ShmChange {
  readonly image: ShmImage
  readonly sequence: number
  readonly frame: DisplayShmFrame
}

/** The caller may keep this group pending while disjoint images advance. */
export interface ShmBatch {
  discard(): Promise<void>
}

export interface ShmTarget {
  readonly host: HTMLElement
  /** Aborting before installation cancels this proposal. */
  readonly signal: AbortSignal
  /** Validate the external placement reservation without changing it. */
  current(): boolean
  /** Synchronous, nonthrowing promotion of already prepared geometry and input. */
  installed(canvas: HTMLCanvasElement): void
}

export interface ShmOutput {
  /** Revokes the binding immediately on explicit retirement or loss, even when idle. */
  readonly retired: AbortSignal
  readonly root: ShmImage
  createImage(): Promise<ShmImage>
  retire(image: ShmImage): Promise<void>
  /** Keep input buffers exclusive until admission. Success transfers them to the service. */
  stage(changes: readonly ShmChange[]): Promise<ShmBatch>
  /** Commit only images that have no placement in the current scene. */
  retain(batch: ShmBatch): Promise<void>
  /** Positions are in output pixels, bottom to top. An omitted image retains its content. */
  present(target: ShmTarget, layers: readonly ShmPlacement[], batch?: ShmBatch): Promise<void>
  /** Reinstall the last committed scene without advancing it. */
  attach(target: ShmTarget): Promise<void>
  /** Resolves after the close receipt or, on service loss, after service termination. */
  dispose(): Promise<void>
}

export const OutputOp = Object.freeze({
  open: "open",
  add: "add",
  retire: "retire",
  reserve: "reserve",
  stage: "stage",
  discard: "discard",
  retain: "retain",
  present: "present",
  attach: "attach",
  decide: "decide",
  close: "close",
} as const)

export interface Layer {
  readonly id: number
  readonly x: number
  readonly y: number
}
export interface Patch {
  readonly id: number
  readonly sequence: number
  readonly frame: DisplayShmFrame
}
export type OutputCommand =
  | {
      readonly op: typeof OutputOp.open
      readonly imageId: number
      readonly width: number
      readonly height: number
    }
  | { readonly op: typeof OutputOp.add | typeof OutputOp.retire; readonly id: number }
  | { readonly op: typeof OutputOp.reserve; readonly bytes: number }
  | { readonly op: typeof OutputOp.stage; readonly updates: readonly Patch[] }
  | { readonly op: typeof OutputOp.discard | typeof OutputOp.retain; readonly batch: number }
  | {
      readonly op: typeof OutputOp.present
      readonly layers: readonly Layer[]
      readonly batch?: number
    }
  | { readonly op: typeof OutputOp.attach }
  | { readonly op: typeof OutputOp.close }
  | { readonly op: typeof OutputOp.decide; readonly installed: boolean }

export interface OutputRequest {
  readonly root: number
  readonly ticket: number
  readonly command: OutputCommand
}
export const OutputResult = Object.freeze({
  reserved: "reserved",
  ready: "ready",
  done: "done",
  failed: "failed",
} as const)
export type OutputResponse =
  | { readonly status: typeof OutputResult.reserved }
  | { readonly status: typeof OutputResult.ready; readonly image: ImageBitmap }
  | { readonly status: typeof OutputResult.done }
  | {
      readonly status: typeof OutputResult.failed
      readonly code: DisplayShmErrorCode
      readonly message: string
    }
export interface OutputReceipt {
  readonly root: number
  readonly ticket: number
  readonly result: OutputResponse
}

const MAX_SPANS = 16
export function checkSpans(frame: DisplayShmFrame) {
  if ((frame.damage?.length ?? 0) > MAX_SPANS || (frame.packedRects?.length ?? 0) > MAX_SPANS)
    throw new RangeError("Too many damage rectangles")
}

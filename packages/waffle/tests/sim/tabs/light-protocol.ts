import type { OwnerLoss } from "../../../vfs/runtime-error.js"
import type { RuntimeStartupStage } from "../../../vfs/shared/startup-stage.js"

export const WORKSPACE = "shared"

/** What a page asks of its light kernel. */
export const KernelCall = {
  /** Take the workspace and open its files, waiting for an owner that has them. */
  OPEN: "open",
  /** Give up on an `OPEN` that still waits. It has no answer of its own. */
  CANCEL: "cancel",
  PARK: "park",
  REATTACH: "reattach",
  CHECK: "check",
  /** Let everything go. */
  CLOSE: "close",
} as const
export type KernelCall = (typeof KernelCall)[keyof typeof KernelCall]

export interface KernelRequest {
  readonly id: number
  readonly call: KernelCall
}

export const KernelNewsKind = { STAGE: "stage", LOST: "lost", ANSWER: "answer" } as const

export type KernelNews =
  | { readonly kind: typeof KernelNewsKind.STAGE; readonly stage: RuntimeStartupStage }
  | { readonly kind: typeof KernelNewsKind.LOST; readonly loss: OwnerLoss }
  | {
      readonly kind: typeof KernelNewsKind.ANSWER
      readonly id: number
      /** Only a park answers something else than true. */
      readonly value: boolean
      readonly error?: string
    }

/** Where the kernel takes its time. */
export const KernelStep = {
  BOOT: "boot",
  MOUNT: "mount",
  COMMIT: "commit",
  DETACH: "detach",
  /** Storage is gone, and the page has not been told. */
  REPORT: "report",
  REOPEN: "reopen",
} as const
export type KernelStep = (typeof KernelStep)[keyof typeof KernelStep]

/** The workspace's files, as one light kernel reaches them. */
export interface KernelFiles {
  /** Another kernel has the files open. */
  readonly busy: boolean
  /** The site has files for the workspace. */
  readonly exist: boolean
  /** The files this kernel opened are still the site's. */
  readonly own: boolean
  /** Who changed the files last. */
  readonly token: string | undefined
  /** Open the files, and make them if the site has none. */
  open(): void
  close(): void
  /** Mark the files as changed by this kernel, and answer the mark. */
  stamp(): string
  /** How many milliseconds `step` takes now. */
  pace(step: KernelStep): number
}

/** The kernel Worker as its page holds it. */
export interface KernelThread {
  readonly worker: Worker
  /** Whether the page sees the Worker's locks, by which it can tell that the Worker is alive. */
  readonly seen: boolean
  /** Call `gone` in the page once it can tell that the Worker is. */
  onExit(gone: () => void): void
}

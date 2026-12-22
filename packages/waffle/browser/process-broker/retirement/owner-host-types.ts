import type { BufferCharge } from "../../../memory/reservations.js"
import type { SlabPoolClock } from "../../../memory/slab-pool.js"
import { objectFreeze } from "../../../proc/intrinsics/core.js"
import type { BootOutcome } from "../../../proc/directory/boot-state.js"
import type { ForkResumeTarget, PipeNoticeDisposition } from "../../../proc/owner/service.js"
import type { OwnerLaunchPayload } from "../../../proc/owner/spawn.js"
import type { ThreadLaunchPayload } from "../../../proc/owner/thread-spawns.ts"
import type { WorkerSource } from "../../worker/source.js"
import type { SpawnLane } from "../contracts.js"

/** What a guest image's bootstrap carries to reach the process owner. */
export interface ProcessOwnerChannel {
  readonly lane: SharedArrayBuffer
  /** The image's private request body region. */
  readonly body: SharedArrayBuffer
  /** The owner's doorbell sequence, shared by every image. */
  readonly doorbell: SharedArrayBuffer
  /** Nonzero once the process owner has faulted: every request fails with EIO. */
  readonly fault: SharedArrayBuffer
  /** The image's end of its attachment port: launch attachments and pipe notices. */
  readonly attachments: MessagePort
  /** The image's end of its coalesced doorbell kick port (`OWNER_DOORBELL_KICK_ARMED`). */
  readonly kick?: MessagePort
}

export interface OwnerSignalResult {
  readonly found: boolean
  readonly delivered: boolean
  readonly pids: readonly number[]
  readonly fatalPids: readonly number[]
}

export interface OwnerSignalNotice {
  readonly root: number
  readonly pids: readonly number[]
  readonly fatalPids: readonly number[]
  readonly signal: number
}

export interface ProcessOwnerHostOptions {
  readonly worker?: WorkerSource
  /** The runtime's boot epoch, sent with the doorbell: owner timers count from it. */
  readonly bootEpochNs: bigint
  /** Proves the Worker's exit through these locks; by default the page's, except on Bun. */
  readonly lifetimeLocks?: LockManager
  /** The owner's authority lane on the filesystem kernel; absent when the runtime has none. */
  readonly kernel?: {
    /** `stopped` runs once the kernel Worker is stopped, or when admission is refused. */
    open(stopped: () => void): SpawnLane
    /** Seal the lane in the kernel: resolves `true` only on affirmative proof. */
    fence(laneId: number): Promise<boolean>
    /** The owner can no longer map the lane: its Worker stopped, or it dropped its view. */
    release(laneId: number): void
  }
  /** The authority-lane kernel is proven stopped or refused the lane. */
  kernelStopped?(): void
  /** The owner Worker's exit is proven. */
  ownerStopped?(): void
  /** The owner Worker lost its exit proof (unproven stop). */
  ownerExitUnproven?(): void
  /** Charged control memory for lanes and the fault word. */
  allocate(length: number): SharedArrayBuffer
  /** A charged growable region, charged at its maximum: an image's request body. */
  allocateGrowable(initial: number, maximum: number): SharedArrayBuffer
  /** Returns a guest image lane's charge once neither the guest nor the owner can map it. */
  release?(buffer: SharedArrayBuffer): void
  /** Captures a ledger charge handle so proven-unmapped guest areas can be slab-pooled. */
  charge?(buffer: SharedArrayBuffer): BufferCharge | undefined
  /** False once the process service is exposed beyond this runtime; disables guest area pooling. */
  isPrivate?(): boolean
  /** Optional idle expiry clock for pooled guest areas; production uses the default unref'd timer. */
  readonly areaPoolClock?: SlabPoolClock | undefined
  retainAlias?(original: SharedArrayBuffer, alias: SharedArrayBuffer): boolean
  reportStopFailure?(error: unknown): void
  launch(payload: OwnerLaunchPayload): void
  sleep?(message: import("../../../proc/owner/service-messages.js").SleepPageMessage): void
  restore?(event: import("../../../proc/owner/service-messages.js").RestorePageMessage): void
  /**
   * Build the image of a reserved thread. It binds the reservation with `ADMIT_THREAD` carrying
   * the payload's ticket, or reports `threadFailed(ticket)` when it cannot. Absent, every
   * `thread-spawn` fails with `EAGAIN`.
   */
  launchThread?(payload: ThreadLaunchPayload): void
  /**
   * Thread image `key` announced its exit. The owner posts this before any launch the joiner's
   * next spawn asks for, so the page counts the image as leaving when that launch finds no room.
   */
  threadExiting?(key: number): void
  /** Synchronous host revocation and observation for a guest lane signal request. */
  signalNotice?(notice: OwnerSignalNotice): void
  /** Pre-rewrite fork fence: freeze Page socket lane claims for `imageKey` and await settlement. */
  fenceForkContext?(imageKey: number): Promise<void> | void
  /** Post-rewrite fork resume: switch Page socket lane context for `imageKey` and un-fence. */
  resumeForkContext?(imageKey: number, target: ForkResumeTarget): Promise<void> | void
  /** The canonical attach of a guest's pipe notice under the root it was admitted with. */
  attachPipe(handle: unknown, rootPid: number): PipeNoticeDisposition
  /** False once the page released the root `rootPid`. */
  rootLive(rootPid: number): boolean
  /** A description cell a guest of root `rootPid` posted for the kernel to relay. */
  postCell?(rootPid: number, cellId: unknown, cell: unknown): void
  /** The kernel refused the slot cell `cellId` was posted for. */
  withdrawCell?(cellId: unknown): void
  /** An image of root `rootPid` had a counted notice dispatched, or its join released. */
  attachmentsNoticed?(rootPid: number): void
  /** The image's `settlePorts` step, before its attachment port's page end closes. */
  settlePorts?(key: number): void
  /** The owner refused request `id` on image `key` (evicts stale precommit targets). */
  onRefused?(key: number, id: number): void
  /** The owner disposed a fork reservation `(key, pid)` without launch/preset (e.g. `FORK_CANCEL`). */
  onForkDisposed?(key: number, pid: number): void
  /** The process owner dropped pipe `id`, which the page retired. */
  onPipeRetired?(id: string): void
  /** The owner settled retirement of image `key` (evicts cached precommit targets). */
  onImageSettled?(key: number): void
  /** The owner latched a terminal boot transition for booted root `root`. */
  onBootTransition?(root: number, outcome: BootOutcome): void
  /** The owner published a waitable signal on an epoll-watched logical `pid`. */
  onEpollSignalWake?(root: number, pid: number, signal: number): Promise<void> | void
  /** The owner updated a PTY slot while `waffle-fs` has epoll TTY watches. */
  onEpollTtyWake?(root: number, slot: number): void
  report(error: unknown): void
  /** Runs once, after every internal request promise has already been rejected. */
  fault(error: unknown, fence: Promise<boolean>): void
}

/**
 * Who maps an image's request area on the page side. A guest Worker reports its physical stop;
 * an embedder's root channel is handed out and never reports one; a command root's area is the
 * page's own, returned once the owner settles the image.
 */
export const ImageHolder = objectFreeze({
  GUEST: "guest",
  EMBEDDER: "embedder",
  COMMAND: "command",
} as const)
export type ImageHolder = (typeof ImageHolder)[keyof typeof ImageHolder]

/** What a guest image registers beside its request area. */
export interface OwnerImageRegistration {
  readonly exitClaimant?: Int32Array | null | undefined
  readonly claim?: Int32Array
  readonly continuation?: true
  readonly sleepWake?: import("../../../core/control/sleep.js").WakeIdentity
  readonly restore?: import("../../../proc/owner/service-messages.js").RestoreRegistration
  readonly parkLane?: SharedArrayBuffer
  readonly copyControl?: SharedArrayBuffer
  readonly onAccepted?: () => void
  readonly onSettled?: (proven: boolean) => void
  /**
   * A secondary thread image: it binds the `thread-spawn` reservation `ticket` in the epoch of
   * main image `mainImage`, with its own park lane, instead of registering a process image.
   */
  readonly thread?: Readonly<{ mainImage: number; ticket: number; parkLane: SharedArrayBuffer }>
}

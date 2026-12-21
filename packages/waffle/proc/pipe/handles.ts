import type { PipeDirection } from "../../core/slot-kind.js"
import type { BootstrapClaimed } from "../../core/control/bootstrap-claim.ts"
import type { SharedControlAllocator } from "../../memory/control.js"
import type { PipePublicationRegistry, PipePublicationRegistryHandle } from "./registry.js"
import type { PipeBufferSource } from "./reuse.js"

/* What makes a pipe, and the cloneable data that names a pipe, one of its ends or a reservation. */

export interface PipeOptions extends BootstrapClaimed {
  /**
   * Bytes of one ring. A process has one in each direction, and takes another only if its last
   * release closed that one and it cannot be reopened yet. Must be a power of two.
   */
  capacity?: number
  maxWriters?: number
  maxReaders?: number
  /** Share this word across a process service so one poll can wait on unrelated descriptors. */
  wake?: Int32Array
  /** Service-wide canonical cursors let an authorized killer revoke unknown descendant pipes. */
  registry?: PipePublicationRegistry
  /** Supervisor lifecycle callback after every reference/reservation is gone. */
  onClosed?(): void
  /** Guest stop/fatal check run before blocking in `PipeEndpoint.read`/`write`. */
  checkActive?(): void
  /** Nonconsuming signal-pending probe; interrupts blocking pipe read/write with `-EINTR`. */
  interrupted?(): boolean
  /** True when `wake` is the process directory wake word notified on job stop. */
  sharedDirectoryWake?: boolean
  /** Where a Worker that uses the buffers of its closed pipes again gets them. */
  buffers?: PipeBufferSource
  /** Realm-local accounting hook. Never placed in cloneable endpoint handles. */
  allocateShared?: SharedControlAllocator
  /**
   * Only this realm maps the pipe, so no page serves it to the kernel: its ends hand the kernel
   * no ring and release their own references on close.
   */
  realmLocal?: boolean
}
/** Structured-cloneable capability. Transfer preserves one reference; forProcess/duplicate
 * reserve new references. Slot incarnations fence supported operations after reuse.
 */
export interface PipeEndpointHandle extends BootstrapClaimed {
  /** SAB wrappers change identity when cloned; this stable id identifies the underlying pipe. */
  id: string
  /** Creator-minted stable identity of the physical ring + cell allocation, preserved across reuse. */
  allocationId?: string
  buffer: SharedArrayBuffer
  capacity: number
  maxWriters: number
  maxReaders: number
  wake: Int32Array
  pid: number
  mode: PipeDirection
  slot: number
  incarnation: number
  lifetime: SharedArrayBuffer
  /** Shared by every inherited/duplicated reference to this open description. */
  fdflags: SharedArrayBuffer
  /** Stable open-description id minted once per new `fdflags` cell and preserved on transfer. */
  descriptionId?: string
  registry: PipePublicationRegistryHandle
  /** Which of the buffer's pipes this is: a program uses the buffer of a closed pipe again. */
  use: number
}

/**
 * One reference a spawn reserved on the child's ring before the child has a lifetime cell.
 * Plain data, so it crosses realms; whoever holds it consumes it once, by bind or release.
 */
export interface PipeReservation {
  readonly pipeId: string
  readonly pid: number
  readonly mode: PipeDirection
  readonly slot: number
  readonly incarnation: number
}
/** What every endpoint of one pipe shares: enough to reserve, bind and release its ends. */
export type PipeSharedHandle = Pick<
  PipeEndpointHandle,
  | "id"
  | "allocationId"
  | "buffer"
  | "capacity"
  | "maxWriters"
  | "maxReaders"
  | "wake"
  | "registry"
  | "use"
>

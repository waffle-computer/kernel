import type { ContextKey, ExecutableCwdContext } from "../vfs/types.js"
import type { ImageRecord } from "../vfs/kernel/image-record.js"
import type { ProcessAdmissionObserver } from "./admission.js"
import type { DirectoryHandle, findDirectoryJob } from "./directory.js"
import type { ResolvedExecutable, ResolvedModule } from "./registry.js"
import type { ProcessSupervisor } from "./supervisor.js"
import type { SpawnFinalizer } from "./supervisor/spawn-finalizer.js"
import type { ExecCaller } from "./table.js"
import type { ProcessContext, ProcessExit, ProcessHandle } from "./types.js"
import type { WorkerDescriptorCodec, WorkerProcessTransport } from "./worker-client.js"

export type SharedJob = NonNullable<ReturnType<typeof findDirectoryJob>>

export interface ReservedExec {
  populate(): Promise<string | null | undefined>
  /**
   * The exec maps explicit kernel descriptors. `populate` binds them before the owner seal, so a
   * source a sibling replaced while the executable resolved still refuses the call.
   */
  readonly bindsBeforeSeal?: boolean
  /** Retained live kernel cwd for exact exec (`string` = canonical path, `null` = unlinked). */
  readonly stagedCwd?: string | null
  /** Retained kernel process identity whose live `cwdRef` resolves relative exec paths. */
  readonly cwdContext?: ExecutableCwdContext
}

export interface WorkerProcessBrokerOptions {
  /** The successful directory claim returns the leader outcome even after freeing the row. */
  onJobCollected?(root: WorkerProcessTransport, group: SharedJob, exit: ProcessExit): void
  /** Reuse the host's supervisor and executable registry, including its legacy Bun children. */
  supervisor(): Promise<ProcessSupervisor>
  /** The admitted transport for `pid` was replaced or dropped, such as when it was reaped. */
  onTransportChanged?(pid: number): void
  codec: WorkerDescriptorCodec | ((transport: WorkerProcessTransport) => WorkerDescriptorCodec)
  /** Releases transferred lifetimes even if constructing the importing codec fails. */
  discard?(token: unknown): void
  /** Optional pipe layer hook; the ownership transport has no dependency on pipe primitives. */
  pumpPipes?(): void
  /** Fence host work for an identity whose spawn failed before supervisor admission. */
  quiesce?(pid: number, transport: WorkerProcessTransport): void | Promise<void>
  onError?(error: unknown): void
  /** Transport admission only; the host owns adapter launch and startup-failure diagnostics. */
  onAdmission?: ProcessAdmissionObserver
  /** Captures the exact lifetime once the supervisor owns its process record. */
  nativeReturn?(transport: WorkerProcessTransport, deferred?: boolean): () => void
  /** Live launch boundary: clear deferred native return on `NativeObservationOwner`. */
  clearDeferredObservation?(pid: number): void
  /** Closed-root abandonment: remove drained `NativeObservationOwner` without writing word 78. */
  abandonObservation?(pid: number): void
  /** Track a no-Worker `SpawnFinalizer` for disposal settlement; returns an untrack callback. */
  trackNoWorkerFinalizer?(finalizer: SpawnFinalizer): () => void
  onAdmitted?(transport: WorkerProcessTransport): void
  beforeAdmit?(transport: WorkerProcessTransport): void
  /** Whether the child's command was stopped, which refuses it without a failure. */
  commandStopped?(transport: WorkerProcessTransport): boolean
  transferCleanup?(transport: WorkerProcessTransport, cleanup: () => Promise<void>): Promise<void>
  retireRejected?(transport: WorkerProcessTransport): Promise<void> | undefined
  canExec?(transport: WorkerProcessTransport, caller?: ExecCaller): boolean
  /**
   * The filesystem context key `transport`'s process runs in, which an exec-access query for a
   * relative path with an empty cwd resolves against. Without it such a query is unsupported.
   */
  filesystemContextKey?(transport: WorkerProcessTransport): ContextKey | undefined
  /**
   * Exec admission, before the commit: give the successor its own holds on the described
   * descriptors and its own attached filesystem lane. Write the resources into the transport. A
   * rejection has already released whatever it took. `active` turns false once the source dies.
   */
  reserveExec?(
    transport: WorkerProcessTransport,
    source: WorkerProcessTransport,
    described: readonly unknown[],
    active: () => boolean,
    /** The program the exec asked for, which `/proc` shows until the page resolves it. */
    image: ImageRecord,
  ): Promise<ReservedExec>
  /** The exec committed: the staged successor may become visible. */
  publishExec?(transport: WorkerProcessTransport): void | Promise<void>
  /** Release what `reserveExec` staged for an exec that did not commit. */
  discardExec?(transport: WorkerProcessTransport): void | Promise<void>
  /** Route safe child exit confirmation through ProcessOwner (`SIGCHLD` + zero-window auto-reap). */
  confirmProcess?(
    handle: DirectoryHandle,
    retire?: boolean,
  ): Promise<{
    readonly pid: number
    readonly job: number
    readonly autoReaped: boolean
    readonly adoptedAutoReaped?: readonly { readonly pid: number; readonly job: number }[]
  }> | null
  /** Called after owner-side child auto-reap reconciliation drops host bookkeeping. */
  onAutoReaped?(): void
}

export interface RestoredWorker {
  readonly executable: ResolvedModule
  adopt(context: ProcessContext): ProcessHandle
}

/** The page's side of one owner-committed spawn while admission runs. */
export interface SpawnReceipt {
  readonly restored?: RestoredWorker
  /** The child's filesystem attach; a rejection rejects the spawn as a start failure. */
  readonly attached: Promise<void>
  /** False once the page closed process admission, as a process-owner fault does. */
  open(): boolean
  /**
   * Join the filesystem attach and undo it, unless the child registered. A refusal joins it
   * before it confirms the child, so no wait sees the child while the attach still holds its
   * kernel record; a rejection is a cleanup failure.
   */
  rollback(): Promise<void>
  /** The child is registered: publish its kernel record. */
  registered(): void
  /** True when this receipt commits a `FORK_EXEC` (requires `preparedExecutable`, never falls back). */
  readonly forkExec?: true
  /** Single-use prepared target from precommit `FORK_EXEC` resolution, transferred on reservation. */
  takePreparedExecutable?(): ResolvedExecutable | undefined
  /** Link the universal one-shot finalizer to this receipt before any fallible/awaitable step. */
  installFinalizer?(finalizer: SpawnFinalizer): void
  /** One-shot `STAMP_WITNESS` settlement (`1 -> 0` + `active - 1`). */
  settleStamp?(): void
  /** Remove this receipt from the received map once its finalizer completes or abandons. */
  untrack?(): void
}

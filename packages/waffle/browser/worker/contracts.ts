import type { SleepJoinKey, SleepWait, WakeIdentity } from "../../core/control/sleep.js"
import type { GraphicsConnection } from "../display/protocol.js"
import type { AudioConnection } from "../audio/protocol.js"
import type { MediaConnection } from "../media/protocol.js"
import type { ProgramBufferMeta, SharedControlGrant } from "../../memory/control.js"
import type { NotificationConnection } from "../notification-relay.js"
import type { NotificationWaitScope } from "../notification-wait.js"
import type { TerminalOutputConnection } from "../terminal-output.js"
import type { Preview1NetworkConnection } from "../preview1-network-types.js"
import type { SocketLaneConnection } from "../net/socket-lane-layout.js"
import type { ActiveDataRange } from "../../memory/active-data.js"
import type { ProcessOwnerChannel } from "../process-broker/process-owner.js"
import type { RuntimeHostIdentity, RuntimeProcessIdentity } from "../process-context.js"
import { ExecutionUnwind } from "../../core/unwind.js"
import type { Wasi, Stream } from "../../core/index.js"
import type { KeptDescription } from "../../core/descriptor-adopt.js"
import type { LifetimeArm } from "../../core/lifetime.js"
import type { WorkerLifetimeReply } from "../../core/worker-exit-lock.js"
import type { MemoryGroupMemberRequest } from "../../group/protocol.js"
import type { ProcessABI } from "../../proc/abi.js"
import type { ControlCells } from "../../proc/control.js"
import type { ProcessObservationTransfer } from "../../proc/observation.js"
import type { OutcomeTransfer, OutcomeWord } from "../../proc/outcome.js"
import type { StartFailure } from "../../proc/start-failure.js"
import type { ProcessExit } from "../../proc/types.js"
import type {
  WorkerProcessMessage,
  WorkerProcessTransport,
  workerProcessState,
} from "../../proc/worker-client.js"
import type {
  VfsRuntimeClient as FilesystemClient,
  RelayedEndpointsLoader,
  RelayedSyntheticFilesLoader,
  VfsConnection as FilesystemConnection,
} from "../../vfs/runtime-bridge.js"
import type { HostProgramContext } from "./host-program.js"
import type { OutputStream, WorkerMessageType } from "./message-types.js"

// The runtime Worker's request, its messages to the page, and the executor contract a guest
// policy implements. browser/worker.ts re-exports them with the bootstrap that runs them.

export const ForkPausePoint = {
  CAPTURE: "capture",
  BEFORE_FINISH: "beforeFinish",
  REWINDING: "rewinding",
  REWIND_CHECKPOINT: "rewindCheckpoint",
  AFTER_GRANT: "afterGrant",
} as const
export type ForkPausePoint = (typeof ForkPausePoint)[keyof typeof ForkPausePoint]

/** Observed inside the parent Worker while executing live Wasm rewind. */
export interface RewindInterruptWitness {
  readonly checkpoints: number
  readonly fatalResult: number
  readonly trapped: boolean
  readonly resumed: boolean
}

/** Supplied only by a private command-owner observation. */
export interface ContinuationProbe {
  readonly reserveSignal?: number
  readonly failParentRewind?: boolean
  readonly companionDeadlineMs?: number
  readonly gate?: SharedArrayBuffer
  readonly capture?: boolean
  readonly beforeFinish?: boolean
  readonly rewinding?: boolean
  readonly rewindCheckpoint?: boolean
  readonly afterGrant?: boolean
}

export const CapturedMemoryKind = {
  DENSE: "dense",
  SPARSE: "sparse",
} as const
export type CapturedMemoryKind = (typeof CapturedMemoryKind)[keyof typeof CapturedMemoryKind]

export const SPARSE_SNAPSHOT_PAGE_BYTES = 4096

interface DenseCapturedMemory {
  readonly kind: typeof CapturedMemoryKind.DENSE
  readonly totalBytes: number
  data: ArrayBuffer
}

export interface SparseCapturedMemory {
  readonly kind: typeof CapturedMemoryKind.SPARSE
  readonly totalBytes: number
  readonly pageBytes: number
  indices: Uint32Array<ArrayBuffer>
  data: ArrayBuffer
}

export type CapturedMemory = DenseCapturedMemory | SparseCapturedMemory

export interface CapturedImage {
  readonly rooted: boolean
  readonly id: number
  readonly arena: number
  readonly generation: number
  readonly top: number
  readonly topChunk: number
  memory?: CapturedMemory
  /** A sleeping image's terminals and devices, for the image that wakes. */
  descriptions?: readonly KeptDescription[]
}

export const RestoreKind = { SLEEP: "sleep" } as const

interface RestoreImage {
  readonly snapshot: CapturedImage
  readonly companionModule?: WebAssembly.Module
  /** Where instantiation may leave data the snapshot omits. Absent means anywhere. */
  readonly activeData?: ActiveDataRange
  readonly lazyOrdinals?: readonly number[]
}

export interface SleepRestoreSource extends RestoreImage {
  readonly kind: typeof RestoreKind.SLEEP
  readonly wake: WakeIdentity
  readonly wait: SleepWait
  readonly shared?: never
}

interface ForkRestoreSource extends RestoreImage {
  readonly kind?: never
  readonly shared?: {
    readonly guard: { readonly address: number; readonly complete: number }
    readonly entry?: { readonly tid: number; readonly startArg: number }
  }
  readonly control: SharedArrayBuffer
}

export type RestoreSource = ForkRestoreSource | SleepRestoreSource

export interface RuntimeWorkerRequest {
  /** Page-owned pressure token and wait advertisement for a private continuation image. */
  readonly sleepControl?: SharedArrayBuffer
  readonly idleSleepTimeoutMs?: number
  /** A checked command delivered by the built-in launcher, including its restored descendants. */
  readonly continuation?: {
    readonly executable: string
    readonly restore?: RestoreSource
    readonly probe?: ContinuationProbe
    readonly lazyOrdinals?: readonly number[]
    readonly wholeCompanionModule?: WebAssembly.Module
    readonly companionTransfer?: SharedArrayBuffer
  }
  readonly controlGrant: SharedControlGrant
  /** Broker-owned latest actual memory sample, never a limit or a real-time guarantee. */
  memoryObservation?: SharedArrayBuffer
  /** Page-owned per-image completion buffer reused across ordinary exec and child-mode forkExec. */
  execCompletion?: SharedArrayBuffer
  notifications?: NotificationConnection
  network?: Preview1NetworkConnection
  /** Kernel POSIX socket lane (68 KiB SAB + MessagePort); present only when sockets are used. */
  socketLane?: SocketLaneConnection
  /** The full image park lane, including wake, start, wait and activity words. */
  parkLane?: SharedArrayBuffer
  /** Private threaded writer control. Never part of guest linear memory. */
  copyControl?: SharedArrayBuffer
  /** Private to this threaded epoch. Only the image that selects exit writes its tid. */
  readonly exitClaimant?: Int32Array<SharedArrayBuffer>
  graphics?: GraphicsConnection
  audio?: AudioConnection
  media?: MediaConnection
  /** Supplied by the owning page or broker, never read from guest env. */
  hostIdentity?: RuntimeHostIdentity | null
  /**
   * The runtime's boot epoch (`core/control/boot-clock.ts`), installed before guest code runs.
   * Absent only for a Worker launched without a runtime, which counts from its own origin.
   */
  readonly bootEpochNs?: bigint
  module: WebAssembly.Module
  args: string[]
  env: Record<string, string>
  filesystem: FilesystemConnection
  runtimeProcess?: WorkerProcessTransport
  /** This image's process-owner port, lane and fault word; spawns go through it. */
  processOwner?: ProcessOwnerChannel
  /** Authoritative terminal word available before loading process adapters. */
  outcome?: OutcomeTransfer
  observation?: ProcessObservationTransfer
  /** Broker-owned bounded buffer for host terminal output. Without it, output is posted. */
  terminalOutput?: TerminalOutputConnection
  /** Broker-owned memory group membership. Its PIE image links into the shared group memory. */
  memoryGroup?: MemoryGroupMemberRequest
  /**
   * A process's shared memory, this image's alias of the process backing (for either a threaded
   * image or a non-threaded shared-memory image). The module imports it as `env.memory`.
   */
  sharedMemory?: WebAssembly.Memory
  /** True only for a threaded process image (`wasi.thread-spawn` / `wasi_thread_start`). */
  readonly threaded?: boolean
  /**
   * Present for a secondary thread image: it enters `wasi_thread_start(tid, startArg)` instead of
   * `_start`, once the owner answered its spawn.
   */
  threadEntry?: ThreadEntry
  /** Broker-owned exit-proof arm; held until this Worker thread exits. */
  lifetime?: LifetimeArm
  /** Admitted code with fatal-only instrumentation, not an admission bypass. */
  interruptible?: boolean
  trace?: boolean
}

export type SleepMode = "atomics" | "busy-wait"
interface WorkerCompletion {
  /** For threaded images, whether this Worker selected the process outcome. */
  claimed?: boolean
  code: number
  sleep?: SleepMode
  cleanupErrors?: string[]
}
export type RuntimeWorkerMessage =
  | { type: typeof WorkerMessageType.SLEEP_ELIGIBLE }
  | { type: typeof WorkerMessageType.SLEEP_REFUSED; token: number }
  | { type: typeof WorkerMessageType.SLEEP_CAPTURE; joinKey: SleepJoinKey; snapshot: CapturedImage }
  | { type: typeof WorkerMessageType.SLEEP_EXITED }
  | { type: typeof WorkerMessageType.WAKE_READY; wake: WakeIdentity }
  | {
      type: typeof WorkerMessageType.WAKE_FAILED
      wake: WakeIdentity
      errno: number
      message: string
    }
  | {
      type: typeof WorkerMessageType.PAUSE_FORK
      point: ForkPausePoint
      id: number
      witness?: RewindInterruptWitness
    }
  | { type: typeof WorkerMessageType.CAPTURE; snapshot: CapturedImage }
  | { type: typeof WorkerMessageType.RESTORE_READY; id: number }
  | {
      type: typeof WorkerMessageType.RESTORE_FAILED
      id: number
      errno: number
      message: string
      marked: boolean
    }
  | { type: typeof WorkerMessageType.COMPANION_PREPARE; requestId: number }
  | { type: typeof WorkerMessageType.COMPANION_ACK; requestId: number; chunkSeq: number }
  | { type: typeof WorkerMessageType.COMPANION_CANCEL; requestId: number }
  | WorkerProcessMessage
  | WorkerLifetimeReply
  /** The Worker of an `exec` has the program's memory, or `errno` says why not. */
  | { type: typeof WorkerMessageType.IMAGE_PRELOADED; errno: number }
  | {
      type: typeof WorkerMessageType.SHARED_CONTROL_ALLOCATION
      buffer: SharedArrayBuffer
      meta?: ProgramBufferMeta
    }
  | { type: typeof WorkerMessageType.PHASE; name: string; duration: number }
  | { type: OutputStream; data: Uint8Array }
  /** The page drained terminalOutput and waits for this before reading it again. */
  | { type: typeof WorkerMessageType.TERMINAL_OUTPUT }
  | (WorkerCompletion & { type: typeof WorkerMessageType.EXIT; signal?: number })
  | (WorkerCompletion & {
      type: typeof WorkerMessageType.ERROR
      errno?: StartFailure
      message: string
      diagnostic: string
    })
  /**
   * The image's resources were not released: releasing one failed (`cleanupErrors`), or the guest
   * faulted and the image tried none. Never a quiescence acknowledgement: the page stops the Worker.
   */
  | (WorkerCompletion & {
      type: typeof WorkerMessageType.CLEANUP_ERROR
      /** The guest ran out of stack. The Worker runs nothing after this message. */
      faulted?: true
      /** An exec replaces this image. Its failed release fails that exec. */
      replaced?: true
      signal?: number
      message: string
      cleanupErrors: string[]
    })
  | { type: typeof WorkerMessageType.OBSERVATION_ERROR; message: string; cleanupErrors: string[] }
  | { type: typeof WorkerMessageType.DEFAULT_SIGNAL; signal: number }
  /** A secondary thread image ran its start section and waits for the owner to let it enter. */
  | { type: typeof WorkerMessageType.THREAD_STARTED }
  /** A secondary thread returned or stopped during bootstrap and released its own resources. */
  | {
      type: typeof WorkerMessageType.THREAD_RETURNED
      launch: number
      /** The image failed before guest entry. The process goes on. */
      error?: string
      cleanupErrors?: string[]
    }
  /**
   * The thread's bootstrap finished its background work: nothing of that thread runs in this
   * Worker any more, or touches what the page gave it.
   */
  | { type: typeof WorkerMessageType.THREAD_ENDED; launch: number }
  /**
   * A replaced single-threaded main image unwound cleanly and settled its background work:
   * nothing of `generation` runs in this Worker any more, so it may run `generation + 1`.
   */
  | { type: typeof WorkerMessageType.EXEC_UNWOUND; generation: number }
  /** Something failed in this Worker after `launch` ended and before it runs another thread. */
  | { type: typeof WorkerMessageType.IDLE_FAILED; launch: number; message: string }

export interface RuntimeWorkerHost {
  readonly crossOriginIsolated: boolean
  postMessage(message: RuntimeWorkerMessage, transfer?: Transferable[]): void
  addEventListener?(
    type: "error" | "unhandledrejection",
    listener: (event: WorkerTerminalEvent) => void,
  ): void
  removeEventListener?(
    type: "error" | "unhandledrejection",
    listener: (event: WorkerTerminalEvent) => void,
  ): void
}
export interface WorkerTerminalEvent {
  error?: unknown
  reason?: unknown
  preventDefault(): void
}
/** A secondary thread image's entry: its thread id and the guest's start argument, unread. */
export interface ThreadEntry {
  readonly rooted: boolean
  readonly tid: number
  readonly startArg: number
  /** Which of its Worker's launches this is. The Worker names it when the thread ends. */
  readonly launch: number
}

/** The stack ran out, perhaps halfway through an import: the image must not clean up after itself. */
export interface FaultedResult {
  code: number
  signal: number
  faulted: true
}
export const faultedResult = (result: WorkerResult): result is FaultedResult =>
  "faulted" in result && result.faulted === true
export type WorkerResult =
  | { code: number; signal?: number; faulted?: undefined }
  | FaultedResult
  | { error: unknown }
  /** A secondary thread returned from `wasi_thread_start`: only its image ends. */
  | { threadReturned: true }
export type RuntimeWorkerState = ReturnType<typeof workerProcessState>

export interface WorkerSetupContext<R extends RuntimeWorkerRequest = RuntimeWorkerRequest> {
  request: R
  readonly notifications?: NotificationWaitScope
  readonly signal: AbortSignal
  fs: FilesystemClient
  isolated: boolean
  outcome: OutcomeWord | null
  interrupt?: ControlCells
  runtimeState: RuntimeWorkerState | null
  identity: RuntimeProcessIdentity | null
  readonly processIdentity: import("../../proc/types.js").LogicalProcessIdentity | null
  checkActive(): void
  defaultSignal(signal: number): void
  post(type: OutputStream, data: Uint8Array): boolean
  finish(result: WorkerResult): void
}
export interface WorkerBindingsContext<
  R extends RuntimeWorkerRequest = RuntimeWorkerRequest,
> extends WorkerSetupContext<R> {
  wasi: Wasi
}
export interface WorkerExecutionContext<
  R extends RuntimeWorkerRequest = RuntimeWorkerRequest,
> extends WorkerBindingsContext<R> {
  instance: WebAssembly.Instance
  process?: ProcessABI
}

/** Guest policy stays with the executor, without making its engine bindings, transports or
 * module cache part of the bootstrap. Optional hooks run only in the spawned worker. */
export interface WorkerExecutor<R extends RuntimeWorkerRequest = RuntimeWorkerRequest> {
  readonly kind?: "wasm"
  hostCallFd?: number
  env?(request: R): Record<string, string>
  outcome?: SharedArrayBuffer | OutcomeWord
  requestedSignal?: SharedArrayBuffer
  interrupt?: SharedArrayBuffer
  /** Nonconsuming handled/fatal readiness. Required for executor-owned signal transports
   * (interrupt, requestedSignal or signal) when request.runtimeProcess is absent. */
  interruptPending?(): boolean
  stdio?: Partial<Record<0 | 1 | 2, Stream>>
  setup?(context: WorkerSetupContext<R>): void
  /** Extra import namespaces. The runtime_proc namespace remains owned by Waffle. */
  namespaces?(context: WorkerSetupContext<R>): WebAssembly.Imports
  /** Runs after default stdio/preopen creation, before inherited descriptor binding. */
  beforeBindings?(context: WorkerBindingsContext<R>): void
  /** Mutate or replace the linked import object, after bindings and before instantiation. */
  imports?(
    imports: WebAssembly.Imports,
    context: WorkerBindingsContext<R>,
  ): WebAssembly.Imports | void
  /** Compose one process-local instance group using the complete imports-hook result, including
   * auxiliary namespaces. Late work must call checkActive before publication. */
  instantiate?(
    imports: WebAssembly.Imports,
    context: WorkerBindingsContext<R> & {
      bindMemory(memory: WebAssembly.Memory): void
      enterGuest?: () => void
    },
  ): WebAssembly.Instance | Promise<WebAssembly.Instance>
  initialize?(context: WorkerExecutionContext<R>): void
  /** Structured-cloneable child metadata; filesystem and pipeRegistry are reserved. */
  spawnData?(): Record<string, unknown>
  signal?(signal: number, mode: number): number
  signalError?(signal: number): never
  terminalSignal?(error: unknown): number | undefined
  beforeFinish?(): void
  diagnostic?(message: string): void
  /**
   * Runs after descriptors/filesystem have been released, before the exit acknowledgement. It does
   * not run for an image that released nothing, such as one whose stack ran out.
   */
  complete?(code: number, signal?: number): ProcessExit
  instantiated?(context: WorkerExecutionContext<R>): void | Promise<void>
  run(context: WorkerExecutionContext<R>, exited: number | null): number | Promise<number>
}

type GuestOnlyHooks = Exclude<keyof WorkerExecutor, "kind" | "setup" | "run">
export type HostProgramExecutor<R extends RuntimeWorkerRequest = RuntimeWorkerRequest> = {
  readonly kind: "host"
  setup?(context: WorkerSetupContext<R>): void
  run(context: HostProgramContext<R>): number | Promise<number>
} & { readonly [K in GuestOnlyHooks]?: never }

export class RuntimeWorkerSignal extends ExecutionUnwind {
  constructor(readonly signal: number) {
    super(`Process stopped by signal ${signal}`)
  }
}

/** What a bootstrap loads, replaceable where it runs in-process. */
export interface WorkerBootstrapLoads {
  readonly diagnosticClock?: () => number
  readonly onFilesystemRequest?: (opcode: number) => void
  readonly loadProcessClient?: () => Promise<typeof import("../../proc/worker-client.js")>
  /** The pipe-end relay's chunk; the production import by default. */
  readonly loadRelay?: RelayedEndpointsLoader
  /** The synthetic-file relay's chunk, which a process Worker never loads by default. */
  readonly loadSyntheticRelay?: RelayedSyntheticFilesLoader
  /** Whether this Worker could name itself to the page, where its entry already began that. */
  readonly named?: Promise<boolean>
}

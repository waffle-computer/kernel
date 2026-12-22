import type { ContinuationImagePin } from "../../interrupt/companion-store.js"
import type { ExecCaller } from "../../proc/table.js"
import type { OwnedAudioGrant } from "../audio/protocol.js"
import type { OwnedMediaGrant } from "../media/owner.js"
import type { GraphicsGrant } from "../display/protocol.js"
import type { MemberLease } from "../../group/state.js"
import type { Headroom, Ticket } from "../../memory/reservations.js"
import type { ProcessContext, ProcessHandle } from "../../proc/types.js"
import type { WorkerProcessMessage, WorkerProcessTransport } from "../../proc/worker-client.js"
import type {
  VfsConnection as FilesystemConnection,
  VfsIdentity as FilesystemIdentity,
} from "../../vfs/runtime-bridge.js"
import type { NotificationBridge } from "../notification-relay.js"
import type { Preview1Network } from "../preview1-network-types.js"
import type { ProcessStartRecord } from "../process-start.js"
import type { TerminalOutputReader } from "../terminal-output.js"
import type {
  MemoryGroupLaunch,
  ProcessController,
  WorkerLaunchOptions,
  WorkerMemoryObservation,
} from "./contracts.js"
import type { NativeReturnFollowers, NativeStopHandle } from "./native-consumers.js"
import type { OwnerImageRegistration, ProcessOwnerChannel } from "./process-owner.js"
import type { SocketLaneHold } from "./socket-lanes.js"
import type {
  AttachedThread,
  ThreadAttachmentEpoch,
  ThreadAttachmentProvider,
} from "./threads/attachments.js"
import type { ThreadParkHold } from "./threads/park.js"
import type { ThreadWorkerRecord, WorkerCharge } from "./threads/worker-record.js"
import type { CompanionTransferResponder } from "./continuation/companion-transfer.js"
import type { StopDrain, WorkerImage } from "./worker-image.js"
import type { ImageControlHold, NotificationStateHold } from "./exec/in-place.js"
import type { MemoryDeclaration } from "../../memory/declarations.js"
import type { SharedGuestAlias, SharedGuestBacking } from "../../memory/shared-guest.js"

/** Active in-place exec unwind waiter with independent acknowledgment and failure latching. */
export interface ExecUnwindWait {
  acknowledge(generation: number): void
  fail(error: unknown): void
}

/**
 * Accumulated mappings, delayed prior-generation settlement callbacks, and pending attachment
 * drains for a built-in private-memory main Worker reused across in-place `execve` generations.
 */
export interface MainWorkerRecord {
  /** Stable opaque token identifying this physical Worker across in-place `execve` generations. */
  readonly physicalKey: object
  /** Cumulative tracked launch + shared-control SAB bytes mapped into this Worker. */
  mappedBytes: number
  /** `mappedBytes` before the current (or last) generation launched on this Worker. */
  earlierBytes: number
  /** Largest single-generation `mappedBytes` delta observed on this Worker. */
  largestGeneration: number
  /** Delayed settlement callbacks for prior generations; run once on physical Worker exit proof. */
  readonly charges: WorkerCharge[]
  /** Exposure upgrades for retained prior-generation deferred controls on late service handout. */
  readonly expose: (() => void)[]
  /** Pending StopDrains from prior generations' owner attachment ports. */
  late: StopDrain[]
}

/**
 * What `ProcessImages` keeps per process image, and what its broker host provides: the image
 * record from local acquisition through its physical stop, and the host contract it calls.
 */
export interface RuntimeChild {
  sleep?: ReturnType<typeof import("./threads/sleep-control.js").sleepControls>
  /** The original supervisor handle and revokers follow the currently adopted physical image. */
  binding?: { current?: RuntimeChild }
  /** Sleep and rejected wakes retire the lane through the VFS sleep transaction. */
  sleepDetach?: boolean
  sleepWake?: import("../../core/control/sleep.js").WakeIdentity
  continuation?: WorkerLaunchOptions
  continuationPin?: ContinuationImagePin
  companionResponder?: CompanionTransferResponder
  readonly generation: number
  /** The launch's executable alias, applied to this image's spawns at page receipt. */
  readonly executableName?: (name: string) => string
  operationCapture?: number
  readonly transport: WorkerProcessTransport
  readonly launch: ImageLaunch
  /** Shared with the pending launch that created this child. */
  readonly start: ProcessStartRecord
  controllerStopping?: { pending: Promise<void>; controllerStop: boolean }
  controller?: ProcessController
  controllerQuiet?: boolean
  capturedControllerStop?: () => void | Promise<void>
  controllerNativeReturn?: NativeReturnFollowers
  controllerNativeStop?: NativeStopHandle
  fence?: Promise<void>
  finalFence?: Promise<void>
  finalQuiet?: boolean
  revokeController?: () => void
  nativeReturned?: () => void
  memory: BigInt64Array
  identity: Omit<WorkerMemoryObservation, "bytes">
  /** Token for MappedDirectories so a pending exit proof never pins this child's transports. */
  readonly directoryToken: object
  /** Stable opaque token identifying this child's physical Worker (carried across in-place exec). */
  physicalWorker: object
  notifications?: NotificationBridge
  filesystem: FilesystemIdentity
  context: ProcessContext
  readonly workerImage?: WorkerImage
  acknowledged: boolean
  failed: boolean
  stopped: boolean
  quiescence?: Promise<void>
  reaped?: void | Promise<void>
  stopping?: Promise<void>
  /** Main Worker stop for a secondary exec caller, independent of process teardown. */
  mainStop?: Promise<void>
  execExit?: Promise<boolean>
  /** Borrowed Worker stop excludes adapter-owned work and member/process retirement. */
  nativeStopping?: Promise<void>
  /** Exact accepted entry handle, captured before acquisition is published. */
  adapter?: ProcessHandle
  replacing?: boolean
  network?: Preview1Network
  socketLane?: SocketLaneHold
  threadPark?: ThreadParkHold
  /** The main image's park, wait, socket, filesystem and owner attachments. */
  attachments?: ThreadAttachmentEpoch
  /** The main thread's revocation settlement, once started; `revoked` once it settled. */
  revocation?: Promise<void>
  /** A provider's synchronous refusal of that revocation, rethrown to the registered revoker. */
  revocationRefusal?: { readonly error: unknown }
  revoked?: boolean
  graphics?: GraphicsGrant
  audio?: OwnedAudioGrant
  media?: OwnedMediaGrant
  cleanup?(): void
  wake?(): void
  output?: TerminalOutputReader
  group?: MemberLease
  /** The process-owner image key of its owner lane, released after its physical stop. */
  ownerImage?: number
  ticket?: Ticket
  /** True when launched with the built-in Preview 1 launcher and built-in Worker source. */
  builtinPreview1?: boolean
  /** Declared memories recorded for this launch's module (used for in-place exec eligibility). */
  readonly launchMemories?: readonly MemoryDeclaration[]
  /** Accumulated mappings, delayed charges, and drains across in-place exec generations. */
  workerRecord?: MainWorkerRecord
  /** Settles this image's terminal output ring (65,568 B) and root order word (4 B). */
  settleOutput?: (proven: boolean) => void
  /** Deferred hold for this main image's guest-only `memory`, `claim`, and `execCompletion`. */
  imageControls?: ImageControlHold
  /** Two-mapper deferred hold for `notifications.state.buffer` (12 B). */
  notificationHold?: NotificationStateHold
  /** Active in-place exec unwind waiter (acknowledgment and failure latched independently). */
  execUnwind?: ExecUnwindWait
  /** Sticky idle/unwind failure latched independently of `EXEC_UNWOUND` acknowledgment. */
  idleFailure?: { readonly error: unknown }
  /** A threaded process's shared memory and its secondary thread images. */
  sharedGuest?: SharedGuestImages
}

/**
 * The shared memory of a threaded process's epoch and the images that map it. The main image
 * (tid 1) is the `RuntimeChild` that holds this record; every other thread image is in `threads`,
 * and the Worker each runs on in `workers`.
 */
export interface SharedGuestImages {
  rooted?: boolean
  /** True only when the module imports `wasi.thread-spawn` and exports `wasi_thread_start`. */
  readonly threaded: boolean
  /** The selecting image's tid, or zero until a Worker wins this epoch's exit. */
  readonly exitClaimant?: Int32Array<SharedArrayBuffer>
  readonly backing: SharedGuestBacking
  /** The main image's alias. */
  readonly alias: SharedGuestAlias
  /** The memory the aliases map, from the main image's transfer until the backing retires. */
  memory?: WebAssembly.Memory
  /** Detaches `waffle-fs`'s mapper reference and copies out active `MAP_SHARED` bytes. */
  vfsDetach?: () => Promise<void>
  /** The main image's launch; every thread image's start request is built from it. */
  launch?: WorkerLaunchOptions
  /** The main image's connection, captured before its Worker receives the port. */
  mainAttachGeneration?: number
  /** Main wait attachment only, never inherited by a secondary or an exec successor. */
  wakeSignalWait?: () => void
  readonly threads: Map<number, ThreadImageRecord>
  /** Every secondary Worker that may still map the memory, with or without a thread. */
  readonly workers: Set<ThreadWorkerRecord>
  /** The most that one ended thread added to its Worker's `mappedBytes`. */
  largestThread: number
  /** Names the next Worker's alias. The main image's alias is `MAIN_THREAD_ID`. */
  nextWorker: number
  /**
   * The providers of a secondary thread's attachments, installed by the thread component when
   * it loads; the epoch's attachments ask it for every tid but the main image's.
   */
  threadAttachment?: (name: string, thread: AttachedThread) => ThreadAttachmentProvider
  /** Joined only after this epoch first started a secondary image. */
  releaseSpare?: () => Promise<void>
  /** The backing's retirement, once every image's stop started. */
  retiring?: Promise<void>
  /** The process exited or exec closed this epoch to new aliases. */
  sealed: boolean
  /**
   * Whether the terminating image reported its end, crashed or was physically stopped by exec.
   * Until then the supervisor does not confirm the exit and revoke the process's filesystem.
   */
  ended: boolean
}

/** A secondary thread image of a threaded process, from its launch until its thread ended. */
export interface ThreadImageRecord {
  readonly startArg: number
  readonly tid: number
  /** The `thread-spawn` whose reservation the image binds. */
  readonly spawnTicket: number
  readonly creator: number
  readonly worker: ThreadWorkerRecord
  readonly threadPark: ThreadParkHold
  readonly memory: BigInt64Array<SharedArrayBuffer>
  readonly claim: Int32Array<SharedArrayBuffer>
  readonly execCompletion: SharedArrayBuffer
  socketLane?: SocketLaneHold
  companionResponder?: CompanionTransferResponder
  sibling?: FilesystemConnection
  wakeSignalWait?: () => void
  ownerImage?: number
  /** Settlement of `RETIRE_IMAGE` started during an unposted abort, if any. */
  ownerRetire?: Promise<void>
  /** Combined abort settlement promise (Worker cleanup + owner retirement), if still in flight. */
  abortSettling?: Promise<void>
  output?: TerminalOutputReader
  posted: boolean
  /** True once the image posted `THREAD_STARTED`, before guest code enters. */
  entered: boolean
  /** The image's operation diagnostics row, while it has one. */
  operationCapture?: number
  revocation?: Promise<void>
  /** Settles true once the image reported its start section ran, false when it stops first. */
  readonly started: ReturnType<typeof Promise.withResolvers<boolean>>
  /** Settles once the thread returned or its stop began: it is on its way out. */
  readonly stopBegan: ReturnType<typeof Promise.withResolvers<void>>
  /** Settles once the thread is over and its Worker stopped or waits for another thread. */
  readonly over: ReturnType<typeof Promise.withResolvers<void>>
}

export interface ImageLaunch {
  readonly pending?: {
    readonly start: ProcessStartRecord
    readonly acquired: Promise<void>
    readonly settled: Promise<void>
    readonly acquiring: boolean
  }
}

export interface ImageControllerBindings {
  readonly controller?: ProcessController
  readonly controllerQuiet: boolean
  readonly revokeController?: () => void
  readonly capturedControllerStop?: () => void | Promise<void>
  readonly controllerNativeStop?: NativeStopHandle
  readonly controllerNativeReturn?: NativeReturnFollowers
  readonly fence?: Promise<void>
  readonly controllerStopping?: {
    readonly pending: Promise<void>
    readonly controllerStop: boolean
  }
}

export interface ImageHost {
  continuationHooks?(): import("./continuation/hooks.js").ContinuationHooks | undefined
  sendSleep?(message: import("../../proc/owner/service-messages.js").SleepControlMessage): void
  captured?(key: number, snapshot: import("../worker/contracts.js").CapturedImage): void
  suspended(): boolean
  /** Register this image with the process owner; undefined when its root has no owner. */
  processOwnerImage(
    transport: WorkerProcessTransport,
    filesystem: FilesystemIdentity,
    extra?: OwnerImageRegistration,
  ): { readonly key: number; readonly channel: ProcessOwnerChannel } | undefined
  /** Thread image `key` ran its start section; see `ProcessOwnerHost.threadReady`. */
  threadReady(key: number): void
  /** No image was bound for `thread-spawn` ticket `ticket`; see `ProcessOwnerHost.threadFailed`. */
  threadFailed(ticket: number): void
  /** The owner's acknowledgement of the retirement; see `OwnerAttachmentHost.retire`. */
  retireProcessOwnerImage(key: number): Promise<void> | undefined
  /** The launched image's Worker stop settled (terminate returned); close its attachment join. */
  processOwnerImageStopSettled(key: number): void
  /** A launched image's exit proof settled (`true`: unmapped, `false`: unproven). */
  processOwnerImageStopped(key: number, unmapped: boolean): void
  notifyExecutionStopped(key: number): void
  /** What its Worker's terminate waits for on the image's attachment port. */
  processOwnerImageDrain(key: number, fenced: () => boolean, processRuns?: () => boolean): StopDrain
  launchState(context: ProcessContext): ImageLaunch
  nativeReturn(pid: number): (() => void) | undefined
  takeController(pid: number): ImageControllerBindings
  forgetController(pid: number): void
  neverConstructed(error: object, pid: number): void
  admitGroupMember(
    pid: number,
    transport: WorkerProcessTransport,
    join: MemoryGroupLaunch,
    ticket: Headroom | null,
  ): MemberLease
  sealExec(pid: number, generation: number, key: number, threadCpuMicros: number): Promise<void>
  checkGroupIntents(pid: number, directory: string, buffer: SharedArrayBuffer): void
  collect(pid: number): void
  closeObservation(pid: number): void
  failObservation(pid: number, error: unknown): void
  finalizeProcess(pid: number): Promise<void>
  retireController(pid: number, controller: ProcessController | undefined): void
  quiesceProcess(pid: number): void | Promise<void>
  signalStop(pid: number): void
  watch(): void
  report(error: unknown): void
  runtimeMessage(message: WorkerProcessMessage, pid: number, caller?: ExecCaller): Promise<void>
  rejectRuntimeMessage(message: WorkerProcessMessage, pid: number): void
  revokeExecAccess(pid: number, directory: string, generation: number): void
}

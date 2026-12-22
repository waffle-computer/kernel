import { Wasi, type Stream } from "../../core/index.js"
import { isThreadedWorkerRequest, type LibcProfileModule } from "./dependencies.js"
import type { TtyDevices } from "../../core/wasi/constants.js"
import type { CpuClock } from "../../core/control/cpu-clock.js"
import { EAGAIN, SUCCESS } from "../../core/control/errno.ts"
import { describeFailures } from "../../core/control/error-causes.js"
import type { ProcessABI } from "../../proc/abi.js"
import type { VfsRuntimeClient as FilesystemClient } from "../../vfs/runtime-bridge.js"
import { VfsOwnerLostError } from "../../vfs/shared/owner-lost.js"
import {
  arrayAppend,
  closePort,
  isInstance,
  listenAbort,
  objectEntries,
  reflectApply,
  unlistenAbort,
  rethrowStackExhaustion,
} from "../../proc/intrinsics.ts"
import { controlWait, type ControlCells } from "../../proc/control.js"
import { NodeKinds } from "../../core/node-kinds.js"
import {
  captureProcessObserver,
  validateObservationDirectory,
  validateObservationOutcome,
  type ProcessObserver,
} from "../../proc/observation.js"
import { outcomeWord, reviveOutcome, selectOutcome, type OutcomeWord } from "../../proc/outcome.js"
import { directoryState, isCollectedProcess } from "../../proc/directory.js"
import { ExecutableFormatError } from "../../proc/start-failure.js"
import { UNBUDGETED_PIPE_BUFFERS } from "../../proc/pipe/own-buffers.js"
import {
  createSharedControlAllocator,
  installSharedControlAllocator,
  type SharedControlAllocator,
  type SharedControlGrant,
} from "../../memory/control.js"
import { alignBootClock, installBootEpoch } from "../../core/control/boot-clock.js"
import { endIdleWatch } from "./thread-end.js"
import { captureWorkerHost } from "./host-hooks.js"
import { isSignalImportName } from "../../proc/abi/signal-handlers.js"
import type { SignalDispatcher } from "../../proc/abi/signal-dispatcher.js"
import {
  SignalClaim,
  claimedSignalPending,
  requestSelfSignal,
  SignalAction,
  type SignalView,
} from "../../proc/signals.js"
import { ObservationSourceKind, ProcessError, ProcessExitKind, Signal } from "../../proc/types.js"
import type {
  ImageOwnerOptions,
  WorkerProcessClient,
  WorkerProcessClientOptions,
  WorkerProcessMessage,
  WorkerProcessOwner,
  WorkerProcessTransport,
  ownerAttachmentPort,
  workerProcessPipeRegistry,
  workerProcessTtyTable,
} from "../../proc/worker-client.js"
import type { TtyEndpointTransport } from "../../proc/tty/endpoint.js"
import type { WorkerPipeHost } from "../../proc/worker-pipes.js"
import type { createFilesystemDescriptorCodec } from "../../proc/filesystem-codec.js"
import type { Preview1NetworkConnection } from "../preview1-network-types.js"
import type { SocketLaneConnection } from "../net/socket-lane-layout.js"
import type { createRuntimeTerminalCodec } from "../runtime-terminals.js"
import type { GuestOperationBinding } from "../operations/protocol.js"
import type { observePipePoll } from "../operations/guest.js"
import type { OperationWriter } from "../operations/writer.js"
import { deliveredTerminalOutput, type TerminalOutputWriter } from "../terminal-output.js"
import type {
  HostProgramExecutor,
  RuntimeWorkerHost,
  RuntimeWorkerRequest,
  RuntimeWorkerState,
  WorkerExecutor,
} from "../worker.js"
import type { RuntimeProcessIdentity } from "../process-context.js"
import type { AudioGuest } from "../audio/guest.js"
import { RestoreKind, type RestoreSource, type RuntimeWorkerMessage } from "./contracts.js"
import { shareRealmState, type RealmState } from "./realm-state.js"
import type { MediaGuest } from "../media/guest.js"
import type { WorkerForkController, workerImportProfile } from "./fork-controller.js"
import { parkWorkerSleep, type GroupAttachment } from "./job-stop.js"
import { initialPreopens } from "./stdio.js"
import { OutputStream, WorkerMessageType } from "./message-types.js"

interface ProcessBindingOptions {
  fs: FilesystemClient
  transport: WorkerProcessTransport
  wasi: Wasi
  executor: Pick<WorkerExecutor, "spawnData">
  hostOutput: TerminalOutputWriter | undefined
  output(type: OutputStream, data: Uint8Array): number
  cancellation: AbortController
  allocateShared: SharedControlAllocator
  /** What the image's shared control memory is charged to. */
  controlGrant: SharedControlGrant
  /** Page-owned per-image completion buffer reused across ordinary exec and child-mode forkExec. */
  execCompletion?: SharedArrayBuffer
  postMessage(message: WorkerProcessMessage): void
  checkActive(): void
  interrupted?(): boolean
  park?: Int32Array
  parkIfStopped?(): void
  onThreadSpawn(): void
  processOwner?: WorkerProcessOwner
  /** The image's signal claim, which its owner terminal transport takes. */
  signalClaim: SignalClaim
  signalView?: SignalView
  ttyTransport?(): TtyEndpointTransport
  importSocket?: (kernelFd: number, handle: number) => Stream
}

interface ProcessBindingModules {
  WorkerPipeHost: typeof WorkerPipeHost
  createFilesystemDescriptorCodec: typeof createFilesystemDescriptorCodec
  createRuntimeTerminalCodec: typeof createRuntimeTerminalCodec
  workerProcessPipeRegistry: typeof workerProcessPipeRegistry
  workerProcessTtyTable: typeof workerProcessTtyTable
  ownerAttachmentPort: typeof ownerAttachmentPort
}

/** A budget charges a buffer until the program ends, so letting one go there returns nothing. */
function pipeReuseLimit(grant: SharedControlGrant): number {
  return grant.kind === "bounded" ? Infinity : UNBUDGETED_PIPE_BUFFERS
}

export function processBindingOptions(
  options: ProcessBindingOptions,
  modules: ProcessBindingModules,
): WorkerProcessClientOptions {
  const { fs, transport, wasi, executor, checkActive, cancellation, postMessage } = options
  const {
    WorkerPipeHost,
    createFilesystemDescriptorCodec,
    createRuntimeTerminalCodec,
    workerProcessPipeRegistry,
  } = modules
  // Pipe notices go on the image's attachment port, which outlives its Worker channel.
  const attachments = options.processOwner
    ? modules.ownerAttachmentPort(options.processOwner)
    : undefined
  // Publish offsets and pipe status on the same ordered port.
  if (attachments) fs.publishCells(attachments.cells)
  const descriptors = wasi.descriptors
  // A spawned or exec'd image adopts a kernel-backed endpoint its parent exported by slot.
  const fsCodecOptions = {
    ...(options.importSocket ? { importSocket: options.importSocket } : {}),
    importEndpoint: (kernelFd: number) => descriptors.adoptEndpoint(kernelFd),
  }
  const pipes = new WorkerPipeHost({
    allocateShared: options.allocateShared,
    transport,
    checkActive,
    ...(options.interrupted ? { interrupted: options.interrupted } : {}),
    fallback: createFilesystemDescriptorCodec(fs, fsCodecOptions),
    registry: workerProcessPipeRegistry(transport),
    // The page returns buffers of the pipes the attachment port announced.
    ...(attachments ? { reuseLimit: pipeReuseLimit(options.controlGrant) } : {}),
  })

  // Exec describes its descriptors and holds nothing new: the page mints the successor's
  // identity and lane, clones its kernel fds and retains its pipe ends before the commit.
  const prepareExec: NonNullable<WorkerProcessClientOptions["prepareExec"]> = () => {
    checkActive()
    const data = executor.spawnData?.()
    checkActive()
    return {
      data: {
        ...data,
        pipeRegistry: pipes.registry.handle(),
        ttyTable: { buffer: modules.workerProcessTtyTable(transport) },
      },
      codec: createRuntimeTerminalCodec({
        fallback: pipes.codec(createFilesystemDescriptorCodec(fs, fsCodecOptions)),
      }),
    }
  }

  // Spawn describes its descriptors like exec: the process owner retains the child's pipe
  // ends, SPAWN_FDS clones its kernel fds and the page attaches its filesystem.
  const describeSpawn: NonNullable<WorkerProcessClientOptions["describeSpawn"]> = (processKind) => {
    checkActive()
    const data = executor.spawnData?.()
    checkActive()
    return {
      ...(data === undefined ? {} : { data }),
      codec: createRuntimeTerminalCodec({
        fallback: pipes.codec(createFilesystemDescriptorCodec(fs, fsCodecOptions)),
      }),
      ...(processKind === "thread" ? { spawned: () => options.onThreadSpawn() } : {}),
    }
  }

  const owner: ImageOwnerOptions = options.processOwner
    ? { processOwner: options.processOwner, signalClaim: options.signalClaim }
    : {}
  return {
    transport,
    descriptors,
    onDirectSignal: (sig) => {
      fs.events?.epollNotifySignal(sig)
    },
    // Terminal provenance takes priority even when its resolved stream is a PipeEndpoint.
    codec: createRuntimeTerminalCodec({
      fallback: pipes.codec(undefined, options.ttyTransport),
      descriptors,
      output:
        options.hostOutput ??
        deliveredTerminalOutput((target, data) =>
          options.output(target === 2 ? OutputStream.STDERR : OutputStream.STDOUT, data),
        ),
      checkActive,
    }),
    postMessage,
    allocateShared: options.allocateShared,
    ...(options.execCompletion ? { execCompletion: options.execCompletion } : {}),
    createPipe: () => {
      checkActive()
      return pipes.createPipe((reader, writer) => attachments?.postPipePair(reader, writer))
    },
    revokeProcess: (pid) => pipes.revokeProcess(pid),
    registerRevocation: (hook) => {
      listenAbort(cancellation.signal, hook)
      return () => unlistenAbort(cancellation.signal, hook)
    },
    prepareExec,
    describeSpawn,
    ...(options.park ? { park: options.park } : {}),
    ...(options.parkIfStopped ? { parkIfStopped: options.parkIfStopped } : {}),
    ...owner,
    ...(options.signalView ? { signalView: options.signalView } : {}),
  }
}

function transferStdio(stream: Stream | undefined, discarded: Stream[]): Stream | undefined {
  if (stream === undefined) return
  for (let index = discarded.length - 1; index >= 0; index--) {
    if (discarded[index] !== stream) continue
    discarded[index] = discarded[discarded.length - 1]!
    discarded.length--
  }
  return stream
}

export function adoptStdio(descriptors: Wasi["descriptors"], discarded: Stream[]): void {
  for (let index = discarded.length - 1; index >= 0; index--) {
    const stream = discarded[index]!
    if (descriptors.hasResource(stream)) transferStdio(stream, discarded)
  }
}

/**
 * Child descriptor numbers the process's bindings reserve before preopens are placed. The kernel
 * reserves the executor's `hostCallFd` for the process's lifetime, so no binding may target it.
 */
export function bindingTargets(
  transport: { readonly bindings: readonly { readonly fd: number }[] } | undefined,
  network?: { readonly sockets: readonly { readonly fd: number }[] },
  hostCallFd?: number,
): number[] {
  const fds: number[] = []
  if (transport)
    for (let index = 0; index < transport.bindings.length; index++)
      arrayAppend(fds, notHostCallFd(transport.bindings[index]!.fd, hostCallFd, "descriptor"))
  if (!network) return fds
  for (let index = 0; index < network.sockets.length; index++)
    arrayAppend(fds, notHostCallFd(network.sockets[index]!.fd, hostCallFd, "socket descriptor"))
  return fds
}

function notHostCallFd(fd: number, hostCallFd: number | undefined, what: string): number {
  if (fd === hostCallFd)
    throw new ExecutableFormatError(`${what} collides with executor.hostCallFd`)
  return fd
}

/** Run a terminal-owner request, turning its refusal into the positive errno it carries. */
function ttyErrno<T>(checkActive: () => void, request: () => T): T | number {
  checkActive()
  try {
    return request()
  } catch (error) {
    if (isInstance(error, ProcessError)) return error.errno
    throw error
  }
}

export function createWorkerTtyDevices(
  runtimeProcess: WorkerProcessClient,
  checkActive: () => void,
): TtyDevices {
  return {
    open: (device, flags) =>
      ttyErrno(checkActive, () => runtimeProcess.ttyOpenDevice(runtimeProcess.pid, device, flags)),
    setMode: (device, mode) =>
      ttyErrno(checkActive, () => {
        runtimeProcess.ttySetMode(runtimeProcess.pid, device.slot, device.generation, mode)
        return SUCCESS
      }),
  }
}

export function installProcessImports(
  target: Record<string, (...args: number[]) => number | void>,
  imports: ProcessABI["imports"],
  checkActive: () => void,
  observedPoll: ReturnType<typeof observePipePoll> | undefined,
): void {
  const entries = objectEntries(imports)
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!
    const name = entry[0]
    if (isSignalImportName(name)) continue
    const call = name === "poll" && observedPoll ? observedPoll.wrap(entry[1]) : entry[1]
    target[name] = (...args) => {
      checkActive()
      const result = call(...args)
      checkActive()
      return result
    }
  }
}
export interface RaiseSigpipeOptions {
  /** An image that takes no catchable signal discards its `SIGPIPE`; its write still fails. */
  readonly signalClaim: SignalClaim
  readonly isDiagnosticWrite?: () => boolean
  readonly isProtectedInit?: () => boolean
  readonly signalView: SignalView | undefined
  readonly defaultSignal: (signal: number) => void
  readonly checkFatal: () => void
  readonly signalDispatcher?: SignalDispatcher
  /** This image's process client, once bound. */
  readonly runtimeProcess?: () => Pick<
    WorkerProcessClient,
    "raisesThroughOwner" | "raiseSigpipe"
  > | null
}

/**
 * A `SIGPIPE` the main image blocks, or raises once it has started a thread, stays its own
 * as Linux keeps it the writing thread's: no secondary takes it from the process or passes it to a
 * program it execs, and a blocked default waits for main's unblock.
 */
function sigpipeOwnedByMain(options: RaiseSigpipeOptions): boolean {
  const client = options.runtimeProcess?.()
  if (!client?.raisesThroughOwner(Signal.SIGPIPE)) return false
  client.raiseSigpipe()
  options.checkFatal()
  options.signalDispatcher?.dispatchPendingSignals()
  return true
}

/**
 * Canonical `SIGPIPE` publisher shared by `Wasi.fd_write`/`sock_send`, `ProcessABI.write`, and
 * `KernelSocketClient.send`. Discards on non-main threads and host diagnostic writes, latches
 * Phase 1 fork child landing without host handler dispatch, preserves Linux logical PID 1 immunity
 * for unhandled `SIGPIPE` while still delivering installed handlers, unwinds on default fatal
 * action, and dispatches synchronously when handled and unblocked.
 */
export function createRaiseSigpipe(options: RaiseSigpipeOptions): () => void {
  return () => {
    if (options.signalClaim !== SignalClaim.MAIN || options.isDiagnosticWrite?.()) return
    const view = options.signalView
    if (!view) {
      if (!options.isProtectedInit?.()) options.defaultSignal(Signal.SIGPIPE)
      return
    }
    const localChild = view.onTerminalSignal !== undefined
    if (!localChild && sigpipeOwnedByMain(options)) return
    const protectedInit = !localChild && Boolean(options.isProtectedInit?.())
    const result = requestSelfSignal(view.signals, Signal.SIGPIPE, localChild, protectedInit)
    if (localChild && result.action === SignalAction.DEFAULT) {
      view.onTerminalSignal!(Signal.SIGPIPE)
      return
    }
    if (result.action === SignalAction.DEFAULT || result.action === SignalAction.SETTLED) {
      options.checkFatal()
      return
    }
    if (result.action === SignalAction.HANDLED) {
      options.signalDispatcher?.dispatchPendingSignals()
    }
  }
}

export function prepareKernelSockets(
  socketModule: typeof import("./socket-abi.js") | undefined,
  options: {
    readonly socketLane: SocketLaneConnection | undefined
    readonly netImports: Record<string, (...args: number[]) => number>
    readonly host: FilesystemClient
    readonly descriptors: Wasi["descriptors"]
    readonly getMemory: () => WebAssembly.Memory | undefined
    readonly checkActive: () => void
    readonly checkFatal?: () => void
    readonly isJobStopped?: () => boolean
    readonly parkIfJobStopped?: () => void
    readonly park?: Int32Array
    readonly guardImport?: () => void
    readonly interruptPending: (() => boolean) | undefined
    readonly raiseSigpipe: () => void
    readonly signalDispatcher?: SignalDispatcher
  },
) {
  if (!options.socketLane) return undefined
  const { bootstrapWorkerKernelSockets } = socketModule!
  options.checkActive()
  return bootstrapWorkerKernelSockets({
    connection: options.socketLane,
    host: options.host,
    descriptors: options.descriptors,
    netImports: options.netImports,
    memory: () => {
      options.checkActive()
      const mem = options.getMemory()
      if (!mem) throw new ExecutableFormatError("process memory is not bound")
      return mem
    },
    checkActive: options.checkActive,
    ...(options.checkFatal ? { checkFatal: options.checkFatal } : {}),
    ...(options.isJobStopped ? { isJobStopped: options.isJobStopped } : {}),
    ...(options.parkIfJobStopped ? { parkIfJobStopped: options.parkIfJobStopped } : {}),
    ...(options.park ? { park: options.park } : {}),
    ...(options.guardImport ? { guardImport: options.guardImport } : {}),
    ...(options.signalDispatcher ? { signalDispatcher: options.signalDispatcher } : {}),
    interruptPending: options.interruptPending ?? (() => false),
    raiseSigpipe: options.raiseSigpipe,
  })
}

/**
 * The image's interrupt probe: the pending work its claim observes (`claimedSignalPending`), or
 * the executor's own probe for an executor-owned signal transport.
 */
export function workerSignalProbe(
  signalView: SignalView | undefined,
  executor: { interruptPending?(): boolean },
  claim: SignalClaim,
): (() => boolean) | undefined {
  if (signalView) return () => claimedSignalPending(claim, signalView.signals)
  if (executor.interruptPending) return () => executor.interruptPending!()
  return undefined
}

export function socketImporter(
  kernelSockets: { importSocket(_k: number, h: number): Stream } | undefined,
): ((kernelFd: number, handle: number) => Stream) | undefined {
  return kernelSockets?.importSocket
}

export function disposeKernelSockets(
  kernelSockets: { dispose(): void } | undefined,
  releasePort: () => void,
): void {
  if (kernelSockets) kernelSockets.dispose()
  else releasePort()
}

export function captureNetworkPort(
  connection: { readonly port: MessagePort } | undefined,
): () => void {
  if (!connection) return () => {}
  const port = connection.port
  let closed = false
  return () => {
    if (closed) return
    closed = true
    closePort(port)
  }
}

/** Before guest code reads it, bring this Worker's boot clock onto the filesystem kernel's. */
export function alignGuestClock({ client }: FilesystemClient, checkFatal: () => void): void {
  try {
    alignBootClock(() => client.bootClockSync({ checkFatal }))
  } catch (error) {
    // Losing the kernel ends the process; the next filesystem call reports it.
    if (!(error instanceof VfsOwnerLostError)) throw error
  }
}

/** Bind the host and take ownership of launch ports before any executor hook can run. */
export function captureWorkerLaunch<R extends RuntimeWorkerRequest>(
  req: R,
  host: RuntimeWorkerHost,
) {
  const devices = new WorkerDevices(req)
  try {
    endIdleWatch()
    if (req.bootEpochNs !== undefined) installBootEpoch(req.bootEpochNs)
    const hooks = captureWorkerHost(host)
    if (!req.controlGrant) throw new TypeError("Worker bootstrap requires a shared control grant")
    const allocateShared = createSharedControlAllocator(req.controlGrant, (buffer, meta) =>
      hooks.postToHost({
        type: WorkerMessageType.SHARED_CONTROL_ALLOCATION,
        buffer,
        ...(meta ? { meta } : {}),
      }),
    )
    // Only callable device imports reach executor hooks.
    const request =
      devices.hasAudio || devices.hasMedia ? { ...req, audio: undefined, media: undefined } : req
    const restoreAllocator = installSharedControlAllocator(allocateShared)
    return { request, devices, hooks, allocateShared, restoreAllocator }
  } catch (error) {
    devices.closeUnbound()
    throw error
  }
}

/**
 * Reports a fork child that fails before its restore begins, such as on code it could not load.
 * The page then undoes the child and the parent's fork returns at once, not at the restore
 * deadline. A restore that has begun reports its own failure, and so does a wake.
 */
export function restoreRefusal(
  source: RestoreSource | undefined,
  postToHost: (message: RuntimeWorkerMessage) => void,
) {
  let begun = source?.kind === RestoreKind.SLEEP
  return {
    begin(): void {
      begun = true
    },
    refuse(error: unknown): void {
      if (!source || begun) return
      postToHost({
        type: WorkerMessageType.RESTORE_FAILED,
        id: source.snapshot.id,
        errno: EAGAIN,
        message: describeFailures([error]),
        marked: false,
      })
    },
  }
}

const deviceFiles = {
  audio: () => import("../audio/audio-guest.js"),
  media: () => import("../media/media-guest.js"),
}

/**
 * The launch owns each port until its adapter takes over. A secondary thread only drops its
 * own ports, even when startup fails with other threads already using the shared devices.
 */
export class WorkerDevices {
  private audio?: AudioGuest
  private media?: MediaGuest
  private pendingAudio: RuntimeWorkerRequest["audio"]
  private pendingMedia: RuntimeWorkerRequest["media"]
  private readonly shared: (() => void)[] = []
  readonly hasAudio: boolean
  readonly hasMedia: boolean

  constructor(
    req: Pick<RuntimeWorkerRequest, "audio" | "media">,
    private readonly files: typeof deviceFiles = deviceFiles,
  ) {
    this.pendingAudio = req.audio
    this.pendingMedia = req.media
    this.hasAudio = req.audio !== undefined
    this.hasMedia = req.media !== undefined
  }

  needed(imports: ReturnType<typeof workerImportProfile>): boolean {
    return this.hasAudio || this.hasMedia || imports.audio || imports.media
  }

  get imports(): WebAssembly.Imports | undefined {
    if (!this.audio) return this.media?.imports
    if (!this.media) return this.audio.imports
    return { ...this.audio.imports, ...this.media.imports }
  }

  async prepare(
    imports: ReturnType<typeof workerImportProfile>,
    memory: () => WebAssembly.Memory | undefined,
    live: () => void,
    initial:
      | { readonly workerInterrupted?: () => boolean; readonly signalDispatcher: SignalDispatcher }
      | undefined,
  ): Promise<void> {
    const dispatcher = initial?.signalDispatcher
    const signals = {
      interruptPending: initial?.workerInterrupted,
      signalDispatcher: () => dispatcher?.dispatchPendingSignals(),
    }
    if (this.hasAudio || imports.audio) {
      const { prepareAudio, realmState } = await this.files.audio()
      this.share(realmState)
      this.audio = prepareAudio(this.pendingAudio, memory, live, signals)
      this.pendingAudio = undefined
    }
    if (this.hasMedia || imports.media) {
      const { prepareMedia, realmState } = await this.files.media()
      this.share(realmState)
      this.media = prepareMedia(this.pendingMedia, memory, live, signals)
      this.pendingMedia = undefined
    }
  }

  /** Give a loaded device file the state of this Worker for as long as the image lasts. */
  share(copy: RealmState): void {
    arrayAppend(this.shared, shareRealmState(copy))
  }

  /** The image has ended. This Worker can go on to run another one. */
  end(): void {
    for (let index = 0; index < this.shared.length; index++) this.shared[index]!()
    this.shared.length = 0
    this.closeUnbound()
  }

  closeUnbound(): void {
    const audio = this.pendingAudio
    const media = this.pendingMedia
    this.pendingAudio = this.pendingMedia = undefined
    try {
      if (audio) closePort(audio.port)
    } finally {
      if (media) closePort(media.port)
    }
  }

  dispose(signaled: boolean, attempt: (cleanup: () => void) => boolean): void {
    attempt(() => this.audio?.dispose())
    attempt(() => this.media?.dispose(signaled))
    attempt(() => this.closeUnbound())
    this.audio = this.media = undefined
  }

  detach(): void {
    try {
      this.audio?.detach()
    } finally {
      try {
        this.media?.detach()
      } finally {
        this.closeUnbound()
      }
    }
  }
}

export async function attachWorkerSockets(
  network: Preview1NetworkConnection | undefined,
  wasi: Wasi,
  checkActive: () => void,
) {
  if (!network?.sockets.length) return undefined
  const { attachPreview1Sockets } = await import("../preview1-socket.js")
  checkActive()
  const attached = attachPreview1Sockets(network, checkActive, (word, expected) => {
    checkActive()
    controlWait(word, 0, expected, 10)
    checkActive()
  })
  attached.install(wasi.descriptors, checkActive)
  return attached
}

export function inheritNamespace(wasi: Wasi, rooted: boolean): void {
  const existing = wasi.state.rootedSnapshot
  if (typeof rooted !== "boolean" || (existing !== undefined && existing !== rooted))
    throw new ExecutableFormatError("missing or conflicting inherited cwd route")
  wasi.state.rootedSnapshot = rooted
}

export async function installWorkerLibcProfile(
  wasi: Wasi,
  module: WebAssembly.Module,
  checkActive: () => void,
  inherited?: boolean,
  preloaded?: Promise<LibcProfileModule>,
): Promise<void> {
  if (!wasi.needsFilesystemExtension(module)) return
  const { installLibcProfile } = await (preloaded ?? import("../../core/wasi/libc-profile.js"))
  checkActive()
  installLibcProfile(wasi, inherited)
}

export interface CapturedOperations {
  readonly observePipePoll: typeof observePipePoll
  readonly writer: OperationWriter
}

export async function captureOperations(
  binding: GuestOperationBinding,
): Promise<CapturedOperations | undefined> {
  try {
    const { createOperationWriters, observePipePoll } = await import("../operations/guest.js")
    const { pipe } = createOperationWriters(binding)
    return { observePipePoll, writer: pipe }
  } catch {
    return undefined
  }
}

type PipeObserver = typeof observePipePoll

export function processPollWait(
  recording: CapturedOperations | undefined,
  options: Omit<Parameters<PipeObserver>[0], "writer">,
) {
  let observedPoll: ReturnType<PipeObserver> | undefined
  if (recording) {
    try {
      observedPoll = recording.observePipePoll({ ...options, writer: recording.writer })
    } catch (error) {
      rethrowStackExhaustion(error)
      observedPoll = undefined
    }
  }
  const { checkActive } = options
  return {
    observedPoll,
    wait:
      observedPoll?.wait ??
      ((ms: number, word: Int32Array, expected: number) => {
        checkActive()
        controlWait(word, 0, expected, ms)
        checkActive()
      }),
  }
}

export function detachTerminalListeners(
  removeListener: RuntimeWorkerHost["removeEventListener"],
  host: RuntimeWorkerHost,
  onError: (event: { error?: unknown; reason?: unknown; preventDefault(): void }) => void,
  onRejection: (event: { error?: unknown; reason?: unknown; preventDefault(): void }) => void,
): void {
  if (!removeListener) return
  reflectApply(removeListener, host, ["error", onError])
  reflectApply(removeListener, host, ["unhandledrejection", onRejection])
}

export function initialProcessOutcome<R extends RuntimeWorkerRequest>(
  request: R,
  executor: WorkerExecutor<R> | HostProgramExecutor<R>,
  acquire: <T>(read: () => T) => T,
): OutcomeWord | SharedArrayBuffer | undefined {
  if (request.runtimeProcess)
    return acquire(() => directoryState(request.runtimeProcess!)).signals.outcome
  if (request.outcome !== undefined) return reviveOutcome(request.outcome)
  if (executor.outcome !== undefined) return executor.outcome
  if (request.observation?.kind === ObservationSourceKind.STANDALONE)
    return reviveOutcome(request.observation.source)
  const observation = request.observation
  if (observation?.kind === NodeKinds.DIRECTORY)
    return acquire(() => directoryState(observation)).signals.outcome
  return undefined
}

export function requestProcessObserver<R extends RuntimeWorkerRequest>(
  request: R,
  executor: WorkerExecutor<R> | HostProgramExecutor<R>,
): ProcessObserver | undefined {
  const observation = request.observation ?? request.runtimeProcess
  if (!observation) return
  if (request.runtimeProcess) validateObservationDirectory(observation, request.runtimeProcess)
  if (request.outcome !== undefined)
    validateObservationOutcome(observation, reviveOutcome(request.outcome))
  if (executor.outcome !== undefined)
    validateObservationOutcome(observation, outcomeWord(executor.outcome))
  return captureProcessObserver(observation)
}

/**
 * `proc_exit` selects its exit code before descriptors, locks and watches go; the outcome is
 * published once the Worker finishes and drains its output. A collected row has nothing to order.
 * When another thread's accepted exec outlives the caller, only the caller ends: `unwindReplaced`
 * leaves the guest. `permittedTid` is the caller's thread id, once it was permitted to start.
 */
export function selectRowExit(
  state: RuntimeWorkerState,
  onClaim?: () => void,
  permittedTid?: () => number | undefined,
  unwindReplaced?: () => never,
): (code: number) => void {
  const select = (code: number) => {
    const exit = { kind: ProcessExitKind.EXITED, code }
    try {
      return selectOutcome(state.signals.outcome, exit, onClaim, permittedTid?.())
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
      return null
    }
  }
  return (code) => {
    if (select(code) === undefined) unwindReplaced?.()
  }
}

export function createWorkerWasi<R extends RuntimeWorkerRequest>(options: {
  readonly onClaim: () => void
  readonly permittedTid: () => number | undefined
  readonly unwindReplaced: () => never
  readonly checkRefusal: () => void
  readonly req: R
  readonly env: Record<string, string>
  readonly fs: FilesystemClient
  readonly stdio: Partial<Record<0 | 1 | 2, Stream | null>> | undefined
  readonly output: (type: OutputStream, data: Uint8Array) => number
  readonly post: (type: OutputStream, data: Uint8Array) => boolean
  readonly sleepCell: Int32Array | null
  readonly perfNow: () => number
  readonly checkActive: () => void
  readonly checkFatal: () => void
  readonly isJobStopped: () => boolean
  readonly parkWhileJobStopped: () => void
  readonly threadPark: Int32Array | undefined
  readonly runtimeState: RuntimeWorkerState | null
  readonly identity: RuntimeProcessIdentity | null
  readonly hostCallFd: number | undefined
  readonly reservedFds: number[]
  readonly interrupt: ControlCells | undefined
  readonly signalView: SignalView | undefined
  readonly signalClaim: SignalClaim
  readonly executor: WorkerExecutor<R> | HostProgramExecutor<R>
  readonly forkController: WorkerForkController | undefined
  readonly namespaces: WebAssembly.Imports | undefined
  readonly groupMember: GroupAttachment
  readonly graphics: { readonly imports: WebAssembly.Imports } | undefined
  readonly devices: WorkerDevices
  readonly netImports: Record<string, (...args: number[]) => number>
  readonly processImports: Record<string, (...args: number[]) => number | void>
  readonly signalDispatcher?: SignalDispatcher
  readonly raiseSigpipe?: () => void
  readonly cpuClock: () => CpuClock | undefined
}): Wasi {
  const { req, checkActive } = options
  return new Wasi({
    pid: options.runtimeState?.processIdentity.pid ?? options.identity?.pid,
    hostCallFd: options.hostCallFd,
    args: req.args,
    env: options.env,
    fs: options.fs,
    preopens: initialPreopens(req.runtimeProcess, req.threadEntry !== undefined),
    reservedFds: options.reservedFds,
    stdio: options.stdio,
    stdout: (data) => {
      options.output(OutputStream.STDOUT, data)
    },
    stderr: (data) => {
      options.output(OutputStream.STDERR, data)
    },
    diagnostic: (data) => {
      options.post(OutputStream.STDERR, data)
    },
    sleep: (ms) => parkWorkerSleep(ms, options.sleepCell, options.perfNow, checkActive),
    ...(options.runtimeState
      ? {
          exiting: selectRowExit(
            options.runtimeState,
            options.onClaim,
            options.permittedTid,
            options.unwindReplaced,
          ),
        }
      : {}),
    threaded: isThreadedWorkerRequest(req),
    checkActive,
    checkFatal: options.checkFatal,
    isJobStopped: options.isJobStopped,
    parkIfJobStopped: options.parkWhileJobStopped,
    ...(options.threadPark ? { park: options.threadPark } : {}),
    ...(options.runtimeState?.wake ? { directoryWake: options.runtimeState.wake } : {}),
    guardImport: () => options.forkController?.assertNotLanding(),
    checkRefusal: options.checkRefusal,
    interrupt: options.interrupt,
    interruptPending: workerSignalProbe(options.signalView, options.executor, options.signalClaim),
    ...(options.signalDispatcher ? { signalDispatcher: options.signalDispatcher } : {}),
    ...(options.raiseSigpipe ? { raiseSigpipe: options.raiseSigpipe } : {}),
    cpuClock: options.cpuClock,
    wait: (word, expected, ms) => {
      checkActive()
      controlWait(word, 0, expected, ms)
      checkActive()
    },
    namespaces: {
      ...options.namespaces,
      ...options.groupMember.namespaces,
      ...options.graphics?.imports,
      ...options.devices.imports,
      runtime_net: options.netImports,
      runtime_proc: options.processImports,
    },
    trace: req.trace ? (line) => console.debug(`[wasi] ${line}`) : undefined,
  })
}

import { installBootEpoch } from "../core/control/boot-clock.js"
import { reopenRoot } from "../core/wasi/constants.js"
import { memoryPublisher } from "../proc/directory/memory-pages.js"
import { WasmJsKind } from "../memory/wasm-format.js"
import { preview1Executor, resolvePreview1Executor } from "./worker/preview1.js"
import { relayedPipeWait } from "./worker/relayed-pipe-wait.js"
import { loadRelays } from "./worker/relays.js"
import {
  imageSignalClaim,
  runThreadEntry,
  threadSpawnNamespace,
  withThreadSpawn,
} from "./worker/thread-entry.js"
export { preview1Executor } from "./worker/preview1.js"

import {
  validateObservationOutcome,
  checkProcessObservation,
  acquireObservedProcess,
  isProcessExecutionTerminated,
  observedProcessExit,
  type ProcessObserver,
} from "../proc/observation.js"
import { importsGpu } from "./display/gpu-imports.js"
import type { GraphicsGuest } from "./gpu/guest.js"
import { createSharedControlAllocator, installSharedControlAllocator } from "../memory/control.js"
import {
  adoptStdio,
  attachWorkerSockets,
  bindingTargets,
  captureNetworkPort,
  captureOperations,
  createRaiseSigpipe,
  createWorkerTtyDevices,
  createWorkerWasi,
  detachTerminalListeners,
  disposeKernelSockets,
  installProcessImports,
  inheritNamespace,
  initialProcessOutcome,
  installWorkerLibcProfile,
  prepareKernelSockets,
  processBindingOptions,
  processPollWait,
  requestProcessObserver,
  socketImporter,
  workerSignalProbe,
} from "./worker/process-bindings.js"
import { bindImportedMemory, createWorkerMemorySampler, startStep } from "./worker/memory.js"
import {
  WorkerForkController,
  createWorkerSignalView,
  hasNonEmptyRecord,
} from "./worker/fork-controller.js"
import {
  createFatalCheckpoint,
  createStandaloneProcImports,
} from "./worker/standalone-proc-imports.js"
import { SignalDispatcher } from "../proc/abi/signal-dispatcher.js"
import { startupControl } from "./notification-wait.js"
import { createProcessIdentity } from "./process-context.js"
import { hostProgramContext } from "./worker/host-program.js"
import {
  ArbiterState,
  execOutlives,
  MAIN_THREAD_ID,
  readArbiter,
} from "../proc/directory/arbiter.js"
import { isCollectedProcess, wakeDirectory } from "../proc/directory.js"
import { ImagePermit } from "./worker/start-permit.js"
import { captureWorkerHost, createSleepCell } from "./worker/host-hooks.js"
import {
  attachGroupMember,
  createJobStopController,
  bindImageParks,
  entryMemory,
  instantiateGuestModule,
  noGroup,
  writeWorkerFile,
  type GroupAttachment,
} from "./worker/job-stop.js"
import { startWorkerCpuClock, type WorkerCpuClock } from "./worker/cpu-clock.js"
import { type ControlCells, controlLoad, controlWait } from "../proc/control.js"
import {
  type OutcomeWord,
  claimThreadOutcome,
  outcomeWord,
  processOutcome,
  readOutcome,
  markStarted,
  SIGNAL_STATUS_BASE,
  waitStatus,
} from "../proc/outcome.js"
// Process bootstrap shared by preview1 commands and injected guest executors.
import {
  ProcessExitKind,
  checkedSignal,
  ProcessErrno,
  ProcessError,
  type ProcessExit,
} from "../proc/types.js"
import { defaultSignalTerminates, SignalClaim, stopsByDefault } from "../proc/signals.js"
import {
  VfsRuntimeClient as FilesystemClient,
  type RelayedEndpointsLoader,
  type RelayedSyntheticFilesLoader,
  isVfsIdentityRevoked as isRevoked,
  revokeVfsIdentity as revokeFilesystem,
} from "../vfs/runtime-bridge.js"
import { type Wasi, WasiExit, type Stream } from "../core/index.js"
import { exitReason, GuestFault, guestOutcome } from "../core/control/guest-exit.js"
import { rethrowStackExhaustion } from "../core/control/stack-exhaustion.js"
import type { TerminalOutputWriter } from "./terminal-output.js"
import {
  closeDiscardedStdio,
  disposeProcessDescriptors,
  hostOutputWriter,
  initialStdio,
  ownedStreams,
  type PosixTeardownMode,
  PosixTeardownKind,
} from "./worker/stdio.js"
import type { ProcessABI, SecondaryTask } from "../proc/abi.js"

import { ExecutableFormatError } from "../proc/start-failure.js"

import type { WorkerProcessClient } from "../proc/worker-client.js"
import {
  isThreadedWorkerRequest,
  loadProcessModulesFor,
  loadSupervisedWaits,
  installSupervisedWaits,
  requestedProcessModules,
  startPreloadedThread,
  takeLifetimeReady,
} from "./worker/dependencies.js"

/**
 * The graphics imports an image links. A program that links WebGPU starts without a graphics
 * session too, as a Linux program linked to GPU libraries starts on a machine without a GPU.
 */
async function prepareGraphics(
  req: Pick<RuntimeWorkerRequest, "graphics" | "module">,
  memory: () => WebAssembly.Memory | undefined,
  live: () => void,
): Promise<GraphicsGuest | undefined> {
  const connection = req.graphics
  if (!connection && !importsGpu(req.module)) return undefined
  const { createAbsentGraphicsGuest, createGraphicsGuest } = await import("./gpu/guest.js")
  live()
  const bound = () => {
    const value = memory()
    if (!value) throw new ExecutableFormatError("Graphics memory is not bound")
    return value
  }
  if (!connection) return createAbsentGraphicsGuest(bound, live)
  return createGraphicsGuest(connection, bound, live)
}
import {
  atomicsStore,
  closePort,
  observeWorkerWrites,
  workerWrites,
  Int32ArrayConstructor,
  typedArrayLength,
  typedArrayBuffer,
  isInstance,
  reflectApply,
  SetConstructor,
} from "../proc/intrinsics.ts"
import type { GuestOperationBinding, ObservedPreview1Bootstrap } from "./operations/protocol.js"
import { claimBootstrap } from "../core/control/bootstrap-claim.ts"

import { awaitWorkerLifetime } from "../core/worker-exit-lock.js"
import { NodeKinds } from "../core/node-kinds.js"
import { OutputStream, WorkerMessageType } from "./worker/message-types.js"
import {
  describeWorkerError,
  pollWasmFatal,
  workerCompletionMessage,
  workerFinishResult,
  writeRuntimeDiagnostic,
} from "./worker/completion.js"
import {
  faultedResult,
  type FaultedResult,
  ForkPausePoint,
  RuntimeWorkerSignal,
  type HostProgramExecutor,
  type RuntimeWorkerHost,
  type RuntimeWorkerRequest,
  type RuntimeWorkerState,
  type SleepMode,
  type WorkerBindingsContext,
  type WorkerExecutionContext,
  type WorkerExecutor,
  type WorkerResult,
  type WorkerSetupContext,
  type WorkerTerminalEvent,
} from "./worker/contracts.js"
export { describeWorkerError } from "./worker/completion.js"
export {
  RuntimeWorkerSignal,
  type HostProgramExecutor,
  type RuntimeWorkerHost,
  type RuntimeWorkerMessage,
  type RuntimeWorkerRequest,
  type RuntimeWorkerState,
  type WorkerBindingsContext,
  type WorkerExecutionContext,
  type WorkerExecutor,
  type WorkerResult,
  type WorkerSetupContext,
} from "./worker/contracts.js"

function logicalProcessIdentity(state: RuntimeWorkerState | null) {
  return state?.processIdentity ?? null
}

// Keep the native clock before an executor can install guest-side globals.
const perfNow = performance.now.bind(performance)
function closeOptionalPort(port: MessagePort | undefined): void {
  if (port) closePort(port)
}

/** What a bootstrap loads, replaceable where it runs in-process. */
export interface WorkerBootstrapLoads {
  readonly loadProcessClient?: () => Promise<typeof import("../proc/worker-client.js")>
  /** The pipe-end relay's chunk; the production import by default. */
  readonly loadRelay?: RelayedEndpointsLoader
  /** The synthetic-file relay's chunk, which a process Worker never loads by default. */
  readonly loadSyntheticRelay?: RelayedSyntheticFilesLoader
}

/** Instantiate one process using explicit capabilities; never creates a page runtime. */
export function bootstrap<R extends RuntimeWorkerRequest>(
  req: R,
  executor: WorkerExecutor<R> | HostProgramExecutor<R>,
  host: RuntimeWorkerHost = globalThis as unknown as RuntimeWorkerHost,
  loads: WorkerBootstrapLoads = {},
): Promise<void> {
  return bootstrapWorker(req, executor, host, undefined, loads)
}

/** The entry has no process or allocation grant until its bootstrap arrives. */
export function preloadThread(
  lifetime: RuntimeWorkerRequest["lifetime"],
  loadModules: (
    shared: boolean,
  ) => ReturnType<typeof loadProcessModulesFor> = loadProcessModulesFor,
): void {
  const { postToHost } = captureWorkerHost(globalThis as unknown as RuntimeWorkerHost)
  startPreloadedThread(lifetime, postToHost, loadModules)
}

export async function bootstrapPreview1(request: RuntimeWorkerRequest): Promise<void> {
  return bootstrap(request, await preview1BootstrapExecutor(request))
}

async function preview1BootstrapExecutor(request: RuntimeWorkerRequest): Promise<WorkerExecutor> {
  try {
    return await resolvePreview1Executor(request)
  } catch (error) {
    return {
      ...preview1Executor,
      setup() {
        throw error
      },
    }
  }
}

/** Internal entry point for the broker envelope. Executor requests never contain the binding. */
export async function bootstrapObservedPreview1(
  envelope: ObservedPreview1Bootstrap,
): Promise<void> {
  return bootstrapWorker(
    envelope[0],
    await preview1BootstrapExecutor(envelope[0]),
    globalThis as unknown as RuntimeWorkerHost,
    envelope[1],
  )
}

async function bootstrapWorker<R extends RuntimeWorkerRequest>(
  req: R,
  executor: WorkerExecutor<R> | HostProgramExecutor<R>,
  host: RuntimeWorkerHost,
  operations?: GuestOperationBinding,
  loads: WorkerBootstrapLoads = {},
): Promise<void> {
  // A Worker the broker already retired is being terminated: it must not report or enter.
  if (!claimBootstrap(req.runtimeProcess)) return
  if (req.bootEpochNs !== undefined) installBootEpoch(req.bootEpochNs)
  const hooks = captureWorkerHost(host)
  if (!req.controlGrant) throw new TypeError("Worker bootstrap requires a shared control grant")
  const allocateShared = createSharedControlAllocator(req.controlGrant, (buffer) =>
    hooks.postToHost({ type: WorkerMessageType.SHARED_CONTROL_ALLOCATION, buffer }),
  )
  const restoreAllocator = installSharedControlAllocator(allocateShared)
  try {
    await bootstrapAllocated(req, executor, host, hooks, allocateShared, operations, loads)
  } finally {
    if (req.copyControl) observeWorkerWrites(undefined)
    restoreAllocator()
  }
}
function canResumeCommand(req: RuntimeWorkerRequest, executor: unknown): boolean {
  return Boolean(
    req.continuation &&
    executor === preview1Executor &&
    req.runtimeProcess &&
    req.processOwner &&
    req.parkLane,
  )
}

async function bootstrapAllocated<R extends RuntimeWorkerRequest>(
  req: R,
  executor: WorkerExecutor<R> | HostProgramExecutor<R>,
  host: RuntimeWorkerHost,
  { postToHost, addListener, removeListener }: ReturnType<typeof captureWorkerHost>,
  allocateShared: (length: number) => SharedArrayBuffer,
  operations: GuestOperationBinding | undefined,
  loads: WorkerBootstrapLoads,
): Promise<void> {
  const restore = req.continuation?.restore
  const workerStarted = () =>
    postToHost({ type: WorkerMessageType.PHASE, name: "worker-start", duration: 0 })
  if (!restore) workerStarted()
  const lifetimeReady = takeLifetimeReady(req.lifetime, postToHost)
  let started = false
  let granted = false
  const recording = operations ? await captureOperations(operations) : undefined
  const threadPark = req.parkLane ? new Int32ArrayConstructor(req.parkLane, 0, 1) : undefined
  const fs = new FilesystemClient(req.filesystem, threadPark, {
    loadRelay: loads.loadRelay,
    loadSyntheticRelay: loads.loadSyntheticRelay,
  })
  const threaded = isThreadedWorkerRequest(req)
  // The relays load beside the rest of bootstrap and install before the first adoption.
  const relays = loadRelays(fs, threaded)
  relays.catch(() => {})
  const { cancellation, notifications, startupCancelled, cancelStartup } = startupControl(
    req.notifications,
    fs,
  )
  let runtimeProcess: WorkerProcessClient | null = null
  let isThreadMember = false
  let hasSpawnedThread = false
  let arbiter: ControlCells | undefined
  let process: ProcessABI | undefined
  let forkController: WorkerForkController | undefined
  let signalDispatcher: SignalDispatcher | undefined
  let processSignalExit: typeof import("../proc/abi.js").ProcessSignalExit | undefined
  let discardedStdio: Stream[] = []
  const sleepCell = threadPark ?? createSleepCell(host)
  const isolated = sleepCell !== null
  const sleepMode: SleepMode = sleepCell ? "atomics" : "busy-wait"
  // A delayed physical Worker can start after its process incarnation was collected.
  // Acquire shared authority inside the cleanup boundary, not after opening fs but before try.
  let outcome: OutcomeWord | null = null
  let observer: ProcessObserver | undefined
  let terminated = false
  let replaced = false
  let lastObservationFailure: unknown
  let diagnosticWrite = false
  let requestedSignal: ControlCells | undefined = executor.requestedSignal
    ? new Int32ArrayConstructor(executor.requestedSignal)
    : undefined
  const revoked = () => isRevoked(req.filesystem)
  let localOutcome: ProcessExit | null = null
  const isRetired = () => revoked() || cancellation.signal.aborted
  // Exec replaces this image without ending the process: leave without reporting an exit.
  const leaveReplaced = () => {
    terminated = true
    replaced = true
  }
  const unwindReplaced = (): never => {
    leaveReplaced()
    throw new WasiExit(1)
  }
  const unwindRetired = (): never => {
    // Exec revokes this lane without ending its process. A safe point can unwind
    // the image, but only the page can prove it stopped and retire its context.
    if (permit.tid !== undefined && arbiter && readArbiter(arbiter).kind === ArbiterState.EXECING)
      unwindReplaced()
    throw new WasiExit(1)
  }
  const checkFatal = () => {
    const retired = isRetired()
    const winner = observedOutcome()
    if (winner?.kind === ProcessExitKind.SIGNALED) defaultSignal(winner.code)
    if (winner) throw new WasiExit(waitStatus(winner))
    if (retired) unwindRetired()
  }
  const checkRetired = () => {
    if (isRetired()) unwindRetired()
  }
  let cpuClock: WorkerCpuClock | undefined
  const jobStop = createJobStopController(
    req.processOwner?.doorbell,
    () => started || granted,
    checkFatal,
    req.processOwner?.kick,
    () => cpuClock?.settle(),
  )
  const isJobStopped = () => jobStop.isStopped()
  const parkWhileJobStopped = () => {
    workerWrites?.checkpoint()
    jobStop.parkWhileStopped()
  }
  const detachCollectedProcess = (error: unknown): void => {
    if (!isCollectedProcess(error)) throw error
    if (observer) {
      const selected = checkProcessObservation(observer)
      if (!selected) throw error
      localOutcome = selected
    }
    // Shared authority can disappear during asynchronous adapter loading, too. Only local
    // cleanup/reporting remains valid; never send an exit for the slot's new incarnation.
    outcome = null
    runtimeProcess = null
    requestedSignal = undefined
    jobStop.clear()
  }
  const observedOutcome = (): ProcessExit | null => {
    if (!observer) return localOutcome ?? (outcome ? readOutcome(outcome) : null)
    try {
      const selected = checkProcessObservation(observer)
      if (selected) localOutcome = selected
      return selected
    } catch (error) {
      // An overflow says nothing about the process: its outcome can still be read and claimed.
      rethrowStackExhaustion(error)
      lastObservationFailure = error
      throw error
    }
  }
  // proc_exit can win the arbiter before claimOutcome publishes the selection.
  const { exitClaimant } = req
  const tid = req.threadEntry?.tid ?? MAIN_THREAD_ID
  const permit = new ImagePermit(req, tid)
  let claimed = false
  const onClaim = () => {
    if (exitClaimant) atomicsStore(exitClaimant, 0, tid)
    claimed = true
  }
  /** The owner refuses an image's requests only after the arbiter names the exec that replaces it. */
  const checkRefusal = () => {
    if (arbiter && permit.tid !== undefined && execOutlives(arbiter, permit.tid)) unwindReplaced()
  }
  /** Undefined when another thread's exec outlives this image, which then reports nothing. */
  const claim = (
    result: Pick<ProcessExit, "kind" | "code">,
    diagnostic?: string,
  ): ProcessExit | undefined => {
    const selected = observedOutcome()
    if (selected) return selected
    try {
      if (outcome) {
        const winner = claimThreadOutcome(outcome, result, permit.tid, onClaim, diagnostic)
        if (!winner) {
          leaveReplaced()
          return undefined
        }
        localOutcome = winner
        if (req.runtimeProcess) wakeDirectory(req.runtimeProcess.directory)
        return localOutcome
      }
    } catch (error) {
      detachCollectedProcess(error)
    }
    return (localOutcome ??= processOutcome(result))
  }
  const defaultSignal = (signal: number): void => {
    checkedSignal(signal)
    const settled = observedOutcome()
    const killed = !settled && requestedSignal && controlLoad(requestedSignal, 0) === 9
    if (!settled && !killed && !defaultSignalTerminates(signal)) {
      if (stopsByDefault(signal))
        throw new ProcessError(ProcessErrno.NOTSUP, "stop signals require a process owner")
      return
    }
    const winner = settled ?? claim({ kind: ProcessExitKind.SIGNALED, code: killed ? 9 : signal })
    if (!winner) return unwindReplaced()
    if (winner.kind !== ProcessExitKind.SIGNALED) throw new WasiExit(waitStatus(winner))
    localOutcome = winner
    if (runtimeProcess && !runtimeProcess.completeSelectedOutcome(winner)) {
      outcome = null
      runtimeProcess = null
      requestedSignal = undefined
      jobStop.clear()
    }
    revokeFilesystem(fs.connection)
    // Logical death is not an acknowledgement that filesystem references were released.
    if (!outcome && winner.kind === ProcessExitKind.SIGNALED)
      postToHost({ type: WorkerMessageType.DEFAULT_SIGNAL, signal: winner.code })
    if (executor.signalError) return executor.signalError(winner.code)
    throw new RuntimeWorkerSignal(winner.code)
  }
  const outcomeSettled = (): boolean => {
    try {
      return (outcome ? readOutcome(outcome) : localOutcome) !== null
    } catch {
      return true
    }
  }
  const checkActive = () => {
    checkFatal()
    parkWhileJobStopped()
    checkFatal()
  }
  // Only the synchronous host-authored diagnostic write may use still-owned I/O after its
  // terminal claim. Guest calls remain guarded, and revocation still retires that authority.
  const checkIoActive = () => {
    if (!diagnosticWrite) {
      checkActive()
      return
    }
    if (revoked()) throw new WasiExit(1)
  }
  // Ownership begins before setup/namespaces can fail or finish the process.
  const ownedStdio = executor.stdio ? { ...executor.stdio } : undefined
  let wasi: Wasi | null = null
  let hostOutput: TerminalOutputWriter | undefined
  let memorySampler: ReturnType<typeof createWorkerMemorySampler> | undefined
  let groupMember: GroupAttachment = noGroup
  let done = false
  let socketNetwork:
    | ReturnType<(typeof import("./preview1-socket.js"))["attachPreview1Sockets"]>
    | undefined
  let kernelSockets:
    | ReturnType<(typeof import("./worker/socket-abi.js"))["attachKernelSockets"]>
    | undefined
  const releaseNetworkPort = captureNetworkPort(req.network)
  const releaseSocketLanePort = captureNetworkPort(req.socketLane)
  const releaseGraphicsPort = captureNetworkPort(req.graphics)
  // Import/capture before executor hooks or guest entry can poison builtins.
  let boundMemory: WebAssembly.Memory | undefined
  let graphics: GraphicsGuest | undefined
  let writeDiagnostic: ((data: Uint8Array) => number) | undefined
  let pendingFinish: Promise<void> | undefined
  const finish = (result: WorkerResult): void => {
    if (done) return
    done = true
    cpuClock?.stop()
    // Terminal output and descriptor teardown can still block after guest execution ends.
    if (req.copyControl) observeWorkerWrites(undefined)
    cancellation.abort()
    cancelStartup()
    pendingFinish = finishOwned(result)
  }
  const finishingOutcome = (): ProcessExit | null => {
    if (observer) {
      const observed = observer.read()
      terminated ||= observed.kind === "terminated"
      if (observed.kind === "selected") localOutcome = observed.result
    }
    if (!terminated && outcome && !localOutcome) return readOutcome(outcome)
    return localOutcome
  }
  const selectCompletion = (result: WorkerResult) => {
    let settled = localOutcome
    let observationFailure =
      observer && isProcessExecutionTerminated(lastObservationFailure, observer)
        ? undefined
        : lastObservationFailure
    try {
      settled = finishingOutcome()
    } catch (error) {
      observationFailure = lastObservationFailure ?? ("error" in result ? result.error : error)
    }
    const { ownCode, ownSignal, startupFailure, ownResult, startupDiagnostic, replacementFailure } =
      workerFinishResult(result, started, req.runtimeProcess?.generation)
    // Claim the runtime outcome before draining so a signal delivered during backpressure
    // cannot replace the original execution failure.
    // A parent may act on this exit at once: deliver every byte the guest wrote first. A stack that
    // ran out may have kept the page from hearing of them, so the page delivers those after its stop.
    if (!terminated && !settled && !faultedResult(result))
      hostOutput?.flush(() => revoked() || outcomeSettled())
    const runtimeDiagnostic =
      !replacementFailure &&
      !observationFailure &&
      !terminated &&
      !executor.complete &&
      started &&
      "error" in result &&
      !settled
    let winner: ProcessExit | null | undefined = null
    if (!terminated && !observationFailure) {
      winner =
        replacementFailure || runtimeDiagnostic || !executor.complete || startupFailure
          ? claim(ownResult, startupDiagnostic)
          : settled
    }
    return {
      settled,
      observationFailure,
      runtimeDiagnostic: runtimeDiagnostic && (!threaded || claimed),
      winner,
      ownCode,
      ownSignal,
      ownResult,
      startupFailure,
      startupDiagnostic,
      replacementFailure,
    }
  }
  const processTeardown = (): PosixTeardownMode => {
    if (threaded || terminated) return { kind: PosixTeardownKind.THREADED_PROCESS }
    if (isThreadMember || hasSpawnedThread) return { kind: PosixTeardownKind.THREAD_MEMBER }
    return { kind: PosixTeardownKind.PROCESS_EXIT }
  }
  const releaseWorkerResources = (
    settled: ProcessExit | null,
    attempt: (cleanup: () => void) => boolean,
  ) => {
    jobStop.clear()
    const descriptorsReleased = attempt(() => {
      if (!wasi) {
        const streams = ownedStreams(ownedStdio)
        closeDiscardedStdio(streams, new SetConstructor())
        return
      }
      disposeProcessDescriptors(wasi, discardedStdio, processTeardown())
    })
    attempt(() => socketNetwork?.dispose())
    attempt(() => disposeKernelSockets(kernelSockets, releaseSocketLanePort))
    // Only a terminal authenticated before finish may authorize signaled graphics cleanup.
    attempt(() =>
      graphics
        ? graphics.dispose(settled?.kind === ProcessExitKind.SIGNALED)
        : releaseGraphicsPort(),
    )
    attempt(releaseNetworkPort)
    attempt(() => closeOptionalPort(req.processOwner?.kick))
    const filesystemReleased = attempt(() => fs.dispose())
    return { descriptorsReleased, filesystemReleased }
  }
  const publishCompletion = (
    result: WorkerResult,
    decision: ReturnType<typeof selectCompletion>,
    released: boolean,
    cleanupErrors: string[],
    attempt: (cleanup: () => void) => boolean,
  ): void => {
    const {
      settled,
      observationFailure,
      ownCode,
      ownSignal,
      ownResult,
      startupFailure,
      startupDiagnostic,
      replacementFailure,
    } = decision
    let { winner } = decision
    if (observationFailure) {
      postToHost({
        type: WorkerMessageType.OBSERVATION_ERROR,
        message: describeWorkerError(observationFailure),
        cleanupErrors,
      })
      return
    }
    if (observer?.read().kind === "terminated") terminated = true
    if (terminated) {
      if (!cleanupErrors.length) return
      const message = cleanupErrors.join("\n")
      if (!replaced) throw new Error(message)
      const { CLEANUP_ERROR: type } = WorkerMessageType
      postToHost({ type, replaced, code: 126, message, cleanupErrors, sleep: sleepMode })
      return
    }
    if (!released) {
      // A failed local release cannot certify quiescence. Leave completion unpublished so
      // the page must fence this process before termination or releasing inherited refs.
      winner ??= claim(ownResult)
      postToHost({
        type: WorkerMessageType.CLEANUP_ERROR,
        ...(threaded ? { claimed } : {}),
        ...(faultedResult(result) ? { faulted: true } : {}),
        code: winner ? waitStatus(winner) : 126,
        signal: winner?.kind === ProcessExitKind.SIGNALED ? winner.code : undefined,
        message: cleanupErrors.join("\n"),
        cleanupErrors,
        sleep: sleepMode,
      })
      return
    }
    if (executor.complete)
      attempt(() => {
        winner = executor.complete!(ownCode, ownSignal)
      })
    const completed = winner ?? claim(ownResult)
    if (!completed) return
    if (!executor.complete) attempt(() => runtimeProcess?.completeSelectedOutcome(completed))
    postToHost(
      workerCompletionMessage(result, completed, {
        legacy: executor.complete !== undefined,
        settled: settled !== null || (threaded && !claimed),
        claimed: threaded ? claimed : undefined,
        runtime: req.runtimeProcess !== undefined,
        startupFailure,
        replacementFailure,
        startupDiagnostic,
        sleep: sleepMode,
        cleanupErrors,
      }),
    )
  }
  /**
   * A secondary thread image that returned, or failed before it could run guest code, ends alone: it
   * forgets the process's descriptors without closing them and releases only its own lanes.
   */
  const finishThreadImage = (result: WorkerResult): void => {
    const cleanupErrors: string[] = []
    const attempt = (cleanup: () => void): void => {
      try {
        cleanup()
      } catch (error) {
        cleanupErrors.push(describeWorkerError(error))
      }
    }
    jobStop.clear()
    attempt(() => notifications?.dispose())
    attempt(() => forkController?.dispose())
    attempt(() => wasi?.dropWatches())
    attempt(() => wasi?.descriptors.forget())
    attempt(() => disposeKernelSockets(kernelSockets, releaseSocketLanePort))
    attempt(() => (graphics ? graphics.detach() : releaseGraphicsPort()))
    attempt(() => closeOptionalPort(req.processOwner?.kick))
    attempt(() => fs.dispose())
    postToHost({
      type: WorkerMessageType.THREAD_RETURNED,
      ...("error" in result ? { error: describeWorkerError(result.error) } : {}),
      ...(cleanupErrors.length ? { cleanupErrors } : {}),
    })
  }
  /**
   * The stack may have run out halfway through a change to shared state. Cleanup here would build on
   * that, so this image only reports its end, and the page stops it as it stops a killed Worker.
   */
  const finishFaulted = (result: FaultedResult): void => {
    try {
      const decision = selectCompletion(result)
      publishCompletion(result, decision, false, [], (cleanup) => {
        cleanup()
        return true
      })
    } catch (error) {
      // The page learns of the end from this Worker's error event, and how it ended from the claim.
      claim({ kind: ProcessExitKind.SIGNALED, code: result.signal })
      throw error
    }
  }
  const finishOwned = async (result: WorkerResult): Promise<void> => {
    if (req.threadEntry && ("threadReturned" in result || !started)) {
      finishThreadImage(result)
      return
    }
    if (faultedResult(result) && !executor.complete) {
      finishFaulted(result)
      return
    }
    const decision = selectCompletion(result)
    const { settled, winner, runtimeDiagnostic, replacementFailure, startupFailure } = decision
    const cleanupErrors: string[] = []
    const collect = (error: unknown): void => {
      if (error instanceof AggregateError && error.errors.length)
        for (const cause of error.errors) collect(cause)
      else cleanupErrors.push(describeWorkerError(error))
    }
    const attempt = (cleanup: () => void): boolean => {
      try {
        cleanup()
        return true
      } catch (error) {
        collect(error)
        return false
      }
    }
    attempt(() => notifications?.dispose())
    // The page reclaims group memory only after this agent physically stops.
    attempt(() => groupMember.dispose())
    if (runtimeDiagnostic && "error" in result) {
      try {
        const pending = writeRuntimeDiagnostic(result.error, wasi, fs, (data) =>
          writeDiagnostic!(data),
        )
        if (pending) await pending
      } catch (error) {
        collect(error)
      }
    }
    attempt(() => executor.beforeFinish?.())
    attempt(() => forkController?.dispose())
    attempt(() => memorySampler?.sample())
    // Legacy transports must buffer diagnostics before publishing logical completion.
    if (
      !terminated &&
      !replacementFailure &&
      executor.complete &&
      "error" in result &&
      (startupFailure
        ? !req.runtimeProcess && winner?.kind === ProcessExitKind.START_FAILED
        : !settled)
    ) {
      attempt(() => executor.diagnostic?.(`${describeWorkerError(result.error)}\n`))
    }
    const released = releaseWorkerResources(settled, attempt)
    const { descriptorsReleased, filesystemReleased } = released
    publishCompletion(
      result,
      decision,
      descriptorsReleased && filesystemReleased,
      cleanupErrors,
      attempt,
    )
  }
  /** What `error` stands for. Before entry nothing the guest did can have ended it. */
  const endedBy = (error: unknown): unknown => (started ? guestOutcome(error) : exitReason(error))
  const terminalResult = (error: unknown): Extract<WorkerResult, { code: number }> | null => {
    if (isInstance(error, WasiExit)) return { code: error.code }
    if (isInstance(error, GuestFault))
      return { code: SIGNAL_STATUS_BASE + error.signal, signal: error.signal, faulted: true }
    const signal =
      isInstance(error, RuntimeWorkerSignal) ||
      (processSignalExit && isInstance(error, processSignalExit))
        ? error.signal
        : executor.terminalSignal?.(error)
    return signal === undefined ? null : { code: SIGNAL_STATUS_BASE + signal, signal }
  }
  const finishError = (thrown: unknown): void => {
    const error = endedBy(thrown)
    if (observer && isProcessExecutionTerminated(error, observer)) {
      terminated = true
      finish({ code: 0 })
    } else if (observer && observedProcessExit(error, observer)) {
      const result = observedProcessExit(error, observer)!
      localOutcome = result
      finish({
        code: waitStatus(result),
        signal: result.kind === ProcessExitKind.SIGNALED ? result.code : undefined,
      })
    } else finish(terminalResult(error) ?? { error })
  }
  const onError = (event: WorkerTerminalEvent) => {
    const error = endedBy(event.error)
    if (observer && isProcessExecutionTerminated(error, observer)) {
      terminated = true
      event.preventDefault()
      finish({ code: 0 })
      return
    }
    const result = terminalResult(error)
    if (result) {
      event.preventDefault()
      finish(result)
    }
  }
  const onRejection = (event: WorkerTerminalEvent) => {
    const error = endedBy(event.reason)
    if (observer && isProcessExecutionTerminated(error, observer)) {
      terminated = true
      event.preventDefault()
      finish({ code: 0 })
      return
    }
    const result = terminalResult(error)
    if (result) {
      event.preventDefault()
      finish(result)
    }
  }
  const acquire = <T>(read: () => T): T =>
    observer ? acquireObservedProcess(observer, read) : read()
  const initializeObservation = (): void => {
    // A valid process must publish even its first adapter-import failure to shared state.
    // Keep this synchronous, while still routing a stale incarnation through finish().
    const observation = req.observation ?? req.runtimeProcess
    try {
      observer = requestProcessObserver(req, executor)
    } catch (error) {
      lastObservationFailure = error
      throw error
    }
    checkActive()
    const sharedOutcome = initialProcessOutcome(req, executor, acquire)
    outcome = sharedOutcome || isolated ? outcomeWord(sharedOutcome) : null
    if (observation && outcome) validateObservationOutcome(observation, outcome)
    if (req.memoryObservation) {
      const publish = req.runtimeProcess ? memoryPublisher(req.runtimeProcess) : undefined
      memorySampler = createWorkerMemorySampler(req.memoryObservation, publish)
    }
  }
  const adoptRuntimeState = (runtime: typeof import("../proc/worker-client.js") | null) => {
    const runtimeState = req.runtimeProcess
      ? acquire(() => runtime!.workerProcessState(req.runtimeProcess!))
      : null
    if (
      !runtimeState &&
      (executor.interrupt || executor.requestedSignal || executor.signal) &&
      typeof executor.interruptPending !== "function"
    ) {
      throw new TypeError(
        "WorkerExecutor.interruptPending is required for executor-owned signal transports",
      )
    }
    const interrupt =
      runtimeState?.signals.interrupt ??
      (executor.interrupt ? new Int32ArrayConstructor(executor.interrupt) : undefined)
    if (runtimeState) {
      arbiter = runtimeState.signals.arbiter
      isThreadMember = runtimeState.processKind === "thread"
      outcome = runtimeState.signals.outcome
      requestedSignal = runtimeState.signals.requestedSignal
      bindImageParks(
        req,
        runtimeState,
        jobStop,
        threadPark,
        checkFatal,
        unwindRetired,
        permit.granted,
      )
    }
    return { runtimeState, interrupt }
  }
  const executorStartupOptions = (context: WorkerSetupContext<R>) => {
    if (req.threadEntry) {
      // A granted sibling owes a stop acknowledgement even while waiting for its lane.
      // Keep a lost attachment local to this image until guest code can actually run.
      if (!permit.await(context.runtimeState, checkFatal)) return finish({ threadReturned: true })
      granted = true
      if (!fs.client.settleAttachSync({ checkActive })) return finish({ threadReturned: true })
      checkActive()
    }
    executor.setup?.(context)
    if (done) return
    const env = executor.env?.(req) ?? req.env
    if (done) return
    const namespaces = executor.namespaces?.(context)
    if (done) return
    return { env, namespaces }
  }
  const prepareGuestImports = (
    executor: WorkerExecutor<R>,
    bindingsContext: WorkerBindingsContext<R>,
    bindMemory: (memory: WebAssembly.Memory) => void,
  ): WebAssembly.Imports | undefined => {
    // A group member's PIE image imports the shared memory, its own table, bases and stack.
    const imports = wasi!.imports(req.module, groupMember.bindings(req.module))
    const leave = (error: unknown) => wasi!.leave(error)
    // Linking binds WASI views for a real Wasm start section, which runs inside instantiation.
    // Snapshot before a hook can mutate in place; memory replacement cannot preserve those views.
    const memories = executor.imports
      ? WebAssembly.Module.imports(req.module)
          .filter((entry) => entry.kind === WasmJsKind.Memory)
          .map((entry) => ({ ...entry, memory: imports[entry.module]?.[entry.name] }))
      : undefined
    // A custom executor may add imports for modules other than req.module. Observe the
    // bootstrap-owned functions before policy hooks, then preserve their complete result.
    const prepared = executor.instantiate
      ? (memorySampler?.imports(req.module, imports, leave) ?? imports)
      : imports
    const linked = executor.imports?.(prepared, bindingsContext) ?? prepared
    if (done) return undefined
    if (memories?.some((entry) => linked[entry.module]?.[entry.name] !== entry.memory)) {
      throw new TypeError("executor imports hook cannot replace imported memory")
    }
    bindImportedMemory(req.module, linked, bindMemory)
    const instanceImports = executor.instantiate
      ? linked
      : (memorySampler?.imports(req.module, linked, leave) ?? linked)
    startStep(memorySampler, "instantiating")
    return instanceImports
  }
  const bindGuestInstance = (
    instance: WebAssembly.Instance,
    context: WorkerSetupContext<R>,
    bindMemory: (memory: WebAssembly.Memory) => void,
    instantiating: number,
  ): WorkerExecutionContext<R> => {
    checkActive()
    bindMemory(entryMemory(instance, groupMember.memory))
    if (typeof instance.exports._start !== "function")
      throw new ExecutableFormatError("guest has no _start entry point")
    signalDispatcher?.bind(instance.exports.__waffle_signal_dispatch)
    postToHost({
      type: WorkerMessageType.PHASE,
      name: "instantiate",
      duration: perfNow() - instantiating,
    })
    return { ...context, wasi: wasi!, instance, process }
  }
  const launchGuest = (
    executor: WorkerExecutor<R>,
    executionContext: WorkerExecutionContext<R>,
    instance: WebAssembly.Instance,
    enter: () => void,
  ) => {
    checkActive()
    executor.initialize?.(executionContext)
    if (done) return
    checkActive()
    const exited = wasi!.launch(instance, enter)
    if (addListener) reflectApply(addListener, host, ["error", onError])
    if (addListener) reflectApply(addListener, host, ["unhandledrejection", onRejection])
    return { completion: executor.run(executionContext, exited) }
  }
  let continuation: import("./worker/continuation.js").CommandContinuation | undefined
  try {
    if (!restore) initializeObservation()
    graphics = await prepareGraphics(req, () => boundMemory, checkActive)
    const processModules = requestedProcessModules(req, loads.loadProcessClient)
    const supervisedWaits = loadSupervisedWaits(req)
    const runtime = processModules ? await processModules.client : null
    const setup = () => {
      startStep(memorySampler, "runtime-loaded")
      const { runtimeState, interrupt } = adoptRuntimeState(runtime)
      const signalClaim = imageSignalClaim(req, isThreadMember)
      const signalView = createWorkerSignalView(runtimeState?.signals, signalClaim, req.parkLane)
      signalDispatcher = new SignalDispatcher({
        signalView: () => signalView,
        hasPendingLanding: () =>
          forkController?.hasPendingLanding === true || continuation?.reserved === true,
        checkFatal,
        parkIfJobStopped: parkWhileJobStopped,
        signalClaim,
      })
      const workerInterrupted = workerSignalProbe(signalView, executor, signalClaim)
      hostOutput = hostOutputWriter(req.terminalOutput, {
        checkActive: checkIoActive,
        interrupted: workerInterrupted ?? (() => false),
        doorbell: () => postToHost({ type: WorkerMessageType.TERMINAL_OUTPUT }),
      })
      const initial = initialStdio(
        runtimeState,
        ownedStdio,
        checkIoActive,
        hostOutput,
        req.runtimeProcess,
        req.threadEntry !== undefined,
      )
      const stdio = initial.stdio
      discardedStdio = initial.discarded
      // Default terminal descriptions must post directly: routing their callbacks back through
      // the live fd would recurse, or send an inherited terminal into a redirected file.
      const output = (type: OutputStream, data: Uint8Array, immediate = false): number => {
        checkIoActive()
        const target = type === OutputStream.STDERR ? 2 : 1
        if (hostOutput)
          return immediate ? hostOutput.tryWrite(target, [data]) : hostOutput.write(target, [data])
        postToHost({ type, data }, [typedArrayBuffer(data) as ArrayBuffer])
        return typedArrayLength(data)
      }
      const write = (type: OutputStream, data: Uint8Array, immediate = false): number => {
        if (immediate) checkIoActive()
        else checkActive()
        const fd = type === OutputStream.STDERR ? 2 : 1
        if (!wasi) {
          const stream = stdio?.[fd]
          if (stream) return immediate ? (stream.tryWrite?.([data]) ?? -58) : stream.write([data])
          return output(type, data, immediate)
        }
        const descriptor = wasi.descriptors.get(fd)
        if (!descriptor || (descriptor.rightsBase & (1n << 6n)) === 0n) return -8
        const resource = descriptor.resource
        if (resource.kind === NodeKinds.PATH) return -8
        if (resource.kind === NodeKinds.DIRECTORY) return -31
        // Like preview1, an empty write neither appends nor moves the shared file cursor.
        if (!typedArrayLength(data)) return 0
        if (resource.kind !== NodeKinds.FILE)
          return immediate ? (resource.tryWrite?.([data]) ?? -58) : resource.write([data])
        return writeWorkerFile(fs, resource, data, immediate)
      }
      writeDiagnostic = (data) => {
        diagnosticWrite = true
        try {
          return write(OutputStream.STDERR, data, true)
        } finally {
          diagnosticWrite = false
        }
      }
      const post = (type: OutputStream, data: Uint8Array) =>
        write(type, data) === typedArrayLength(data)
      const identity = createProcessIdentity(runtimeState, req.hostIdentity)
      const context: WorkerSetupContext<R> = {
        identity,
        processIdentity: logicalProcessIdentity(runtimeState),
        request: req,
        notifications,
        signal: cancellation.signal,
        fs,
        isolated,
        outcome,
        interrupt,
        runtimeState,
        checkActive,
        defaultSignal,
        post,
        finish,
      }
      return {
        context,
        runtimeState,
        signalClaim,
        signalView,
        workerInterrupted,
        stdio,
        identity,
        output,
        post,
        interrupt,
      }
    }
    const initial = restore ? undefined : setup()
    await awaitWorkerLifetime(lifetimeReady, startupCancelled)
    const settings = initial
      ? executorStartupOptions(initial.context)
      : { env: req.env, namespaces: undefined }
    if (!settings) return
    const { env, namespaces } = settings
    groupMember = await attachGroupMember(
      req,
      {
        checkActive,
        checkFatal,
        onWaitEnter: () => jobStop.onFutexWaitEnter(),
        onWaitExit: () => jobStop.onFutexWaitExit(),
      },
      cancellation.signal,
      runtime,
    )
    const waits = await supervisedWaits
    const installRelays = await relays.catch((error: unknown) => {
      // A hidden restore must fail before READY. Ordinary startup reports failure at
      // installation, after WASI has taken ownership of the launch descriptors.
      if (restore) throw error
      return () => {
        throw error
      }
    })
    const socketModule = req.socketLane ? await import("./worker/socket-abi.js") : undefined
    const hostModules = await processModules?.host
    const bind = ({
      context,
      runtimeState,
      signalClaim,
      signalView,
      workerInterrupted,
      stdio,
      identity,
      output,
      post,
      interrupt,
    }: ReturnType<typeof setup>) => {
      startStep(memorySampler, "group-joined")
      forkController = new WorkerForkController({
        module: req.module,
        hasProcessOwner: req.processOwner !== undefined,
        hasMemoryGroup: req.memoryGroup !== undefined,
        hasLinkPlan: "linkPlan" in req,
        hasGraphics: req.graphics !== undefined,
        hasCustomInstantiate: executor.instantiate !== undefined,
        hasExecutorNamespaces: hasNonEmptyRecord(namespaces),
        isThreadMember: () => isThreadMember,
        hasSpawnedThread: () => hasSpawnedThread,
        memory: () => boundMemory,
        wasi: () => wasi ?? undefined,
        rebindMemory: (memory) => wasi!.bindMemory(memory),
        process: () => process,
        runtimeProcess: () => runtimeProcess ?? undefined,
        forkExec: (reservationPid, signals, request, onDiagnostic) =>
          runtimeProcess!.forkExec(reservationPid, signals, request, { onDiagnostic }),
        signalView: () => signalView,
        checkActive,
        setSnapshotBytes: (bytes) => memorySampler?.setExtraBytes(bytes),
        onForkRestore: () => signalDispatcher?.resetCritical(),
      })
      // Thread failures count from the grant, but CPU accounting starts only at guest entry.
      const startClock = () => {
        if (!req.parkLane || !req.runtimeProcess) return
        cpuClock = startWorkerCpuClock({
          lane: req.parkLane,
          laneId: req.filesystem.laneId,
          process: req.runtimeProcess,
          secondary: req.threadEntry !== undefined,
          now: perfNow,
        })
      }
      const enter = () => {
        checkFatal()
        if (!started) {
          let committed = true
          if (runtimeProcess) committed = runtimeProcess.started()
          else if (outcome) committed = markStarted(outcome)
          if (!committed) checkFatal()
          started = true
          startClock()
        }
        parkWhileJobStopped()
        checkFatal()
      }
      // Launch descriptors, snapshotted after bindings and before the guest can open its own.
      let inherited: readonly number[] = []
      const checkFatalCheckpoint = () =>
        pollWasmFatal(observer, outcome, localOutcome, observedOutcome, checkRetired)
      const fatalCheckpoint = createFatalCheckpoint(
        enter,
        () => started,
        parkWhileJobStopped,
        checkFatalCheckpoint,
        signalDispatcher!,
      )
      const standaloneProc = createStandaloneProcImports({
        forkController,
        wasi: () => wasi ?? undefined,
        inherited: () => inherited,
        dispatcher: signalDispatcher!,
        executorSignal: executor.signal ? (sig, mode) => executor.signal!(sig, mode) : undefined,
        fatal: fatalCheckpoint,
        defaultSignal,
        checkActive,
        checkFatal,
        parkIfStopped: parkWhileJobStopped,
      })
      const processImports = standaloneProc.imports
      installSupervisedWaits(waits, processImports, {
        memory: () => boundMemory,
        terminal: checkFatalCheckpoint,
        signals:
          req.sharedMemory && threadPark && signalClaim !== SignalClaim.MEMBER
            ? { dispatcher: signalDispatcher!, park: threadPark }
            : undefined,
        stop: jobStop,
      })
      const hostCallFd = executor.hostCallFd
      const reservedFds = bindingTargets(req.runtimeProcess, req.network, hostCallFd)
      const netImports: Record<string, (...args: number[]) => number> = {}
      const raiseSigpipe = createRaiseSigpipe({
        signalClaim,
        isDiagnosticWrite: () => diagnosticWrite,
        isProtectedInit: () =>
          Boolean(runtimeProcess?.isBooted() && runtimeProcess.processIdentity.pid === 1),
        signalView,
        defaultSignal,
        checkFatal,
        signalDispatcher,
        runtimeProcess: () => runtimeProcess,
      })
      wasi = createWorkerWasi({
        onClaim,
        permittedTid: () => permit.tid,
        unwindReplaced,
        checkRefusal,
        signalClaim,
        req,
        env,
        fs,
        stdio,
        output,
        post,
        sleepCell,
        perfNow,
        checkActive,
        checkFatal,
        isJobStopped,
        parkWhileJobStopped,
        threadPark,
        runtimeState,
        identity,
        hostCallFd,
        reservedFds,
        interrupt,
        signalView,
        executor,
        forkController,
        namespaces: withThreadSpawn(
          namespaces,
          threadSpawnNamespace(
            req.module,
            () => runtimeProcess,
            () => wasi!,
          ),
        ),
        groupMember,
        graphics,
        netImports,
        processImports,
        signalDispatcher,
        raiseSigpipe,
        cpuClock: () => cpuClock,
      })
      installRelays(
        wasi.descriptors,
        relayedPipeWait(runtimeState, allocateShared, checkIoActive, workerInterrupted),
      )
      kernelSockets = prepareKernelSockets(socketModule, {
        socketLane: req.socketLane,
        netImports,
        host: fs,
        descriptors: wasi.descriptors,
        getMemory: () => boundMemory,
        checkActive,
        checkFatal,
        isJobStopped,
        parkIfJobStopped: parkWhileJobStopped,
        park: threadPark,
        guardImport: () => forkController?.assertNotLanding(),
        interruptPending: workerInterrupted,
        raiseSigpipe,
        signalDispatcher,
      })
      const bindMemory = (memory: WebAssembly.Memory) => {
        checkActive()
        if (boundMemory && boundMemory !== memory)
          throw new ExecutableFormatError("executor cannot replace bound process memory")
        wasi!.bindMemory(memory)
        boundMemory = memory
        memorySampler?.bind(memory)
      }
      const bindingsContext: WorkerBindingsContext<R> = { ...context, wasi }
      let secondaryTask: SecondaryTask | undefined
      if (req.runtimeProcess) {
        const ttyTransport = () => runtimeProcess!.ttyTransport()
        const [
          ttyRelay,
          { createFilesystemDescriptorCodec },
          { WorkerPipeHost },
          { ProcessABI, ProcessSignalExit, SecondaryTask, installEventFdMaterializers },
          { createRuntimeTerminalCodec, installRuntimeTerminals },
        ] = hostModules!
        if (threaded) installRuntimeTerminals(wasi.descriptors, hostOutput, checkIoActive)
        startStep(memorySampler, "modules-loaded")
        processSignalExit = ProcessSignalExit
        const clientOptions = processBindingOptions(
          {
            fs,
            transport: req.runtimeProcess,
            wasi,
            executor,
            hostOutput,
            output,
            cancellation,
            allocateShared,
            postMessage: (message) => postToHost(message),
            checkActive,
            checkIoActive,
            interrupted: workerInterrupted,
            park: threadPark,
            parkIfStopped: parkWhileJobStopped,
            onThreadSpawn: () => {
              hasSpawnedThread = true
            },
            ttyTransport,
            importSocket: socketImporter(kernelSockets),
            processOwner: req.processOwner,
            signalClaim,
            signalView,
          },
          {
            WorkerPipeHost,
            createFilesystemDescriptorCodec,
            createRuntimeTerminalCodec,
            workerProcessPipeRegistry: runtime!.workerProcessPipeRegistry,
            workerProcessTtyTable: runtime!.workerProcessTtyTable,
            ownerAttachmentPort: runtime!.ownerAttachmentPort,
          },
        )
        const descriptors = clientOptions.descriptors
        runtimeProcess = acquire(() => new runtime!.WorkerProcessClient(clientOptions))
        // Main and sibling images reach each other's PTYs through their own owner request lane.
        ttyRelay?.installRelayedTerminals(descriptors, ttyTransport)
        // Materialize inherited eventfd/timerfd/signalfd slots even when the program imports no constructors.
        installEventFdMaterializers(descriptors, () =>
          process
            ? process.eventStreamHost()
            : {
                fs,
                descriptors,
                claimSignalfd: (ofdId, maxRecords) =>
                  runtimeProcess!.claimSignalfd(ofdId, maxRecords),
                signalView: signalView!,
                signalClaim,
                wake: runtimeProcess!.wake,
                park: threadPark,
                checkFatal,
                isJobStopped,
                parkIfStopped: parkWhileJobStopped,
                checkActive,
                inChildMode: () => false,
              },
        )
        // Record original default-terminal destinations before the hook moves/closes any fd.
        startStep(memorySampler, "installing-bindings")
        executor.beforeBindings?.(bindingsContext)
        if (done) return
        adoptStdio(wasi.descriptors, discardedStdio)
        // The spawn bindings are the main image's: a thread image finds them in the kernel table,
        // and installing them again would replace the descriptors its siblings hold.
        if (req.threadEntry) secondaryTask = new SecondaryTask(runtimeProcess.pid)
        else runtimeProcess.installBindings()
        const inherited = req.threadEntry ?? restore?.snapshot
        if (inherited) inheritNamespace(wasi, inherited.rooted)
        startStep(memorySampler, "bindings-installed")
        const { observedPoll, wait } = processPollWait(recording, {
          entered: () => started,
          memory: () => boundMemory,
          descriptors,
          checkActive,
        })
        process = new ProcessABI({
          reopenRoot: () => reopenRoot(wasi!.state),
          memory: () => {
            checkActive()
            if (!boundMemory) throw new ExecutableFormatError("process memory is not bound")
            return boundMemory
          },
          descriptors: wasi.descriptors,
          fs,
          pid: runtimeProcess.pid,
          secondaryTask,
          processIdentity: runtimeProcess.processIdentity,
          ...(runtimeProcess.isBooted()
            ? { readParentPid: () => runtimeProcess!.parentProcessId() }
            : {}),
          service: runtimeProcess,
          signals: runtimeProcess.signals,
          signalView,
          wake: runtimeProcess.wake,
          park: threadPark,
          futexReady: groupMember.watchReady,
          isJobStopped,
          parkIfStopped: parkWhileJobStopped,
          signalClaim,
          signalDispatcher,
          raiseSigpipe,
          cpuClock: () => cpuClock,
          checkActive,
          createPipe: () => runtimeProcess!.createPipe(),
          wait,
          waitFatal: (ms, word, expected) => {
            checkFatal()
            controlWait(word, 0, expected, ms)
            checkFatal()
          },
        })
        standaloneProc.attachSignalBackend(process.signalBackend)
        installProcessImports(processImports, process.imports, checkActive, observedPoll)
        wasi.setTtyDevices(createWorkerTtyDevices(runtimeProcess, checkActive))
      } else {
        executor.beforeBindings?.(bindingsContext)
        if (done) return
      }
      return {
        enter,
        bindMemory,
        bindingsContext,
        startClock,
        secondaryTask,
        snapshotInherited: () => {
          inherited = wasi!.descriptors.inheritable()
        },
      }
    }
    if (canResumeCommand(req, executor)) {
      const { CommandContinuation } = await import("./worker/continuation.js")
      continuation = new CommandContinuation(req, postToHost)
    }
    if (restore) {
      if (!continuation) throw new ExecutableFormatError("restore requires a prepared command")
      const [{ restoreCommand }, { installLibcProfile }] = await Promise.all([
        import("./worker/restore.js"),
        import("../core/wasi/libc-profile.js"),
      ])
      const command = continuation
      const code = await restoreCommand(command, restore, (instance, checkControl) => {
        const checkActivation = () => {
          checkControl()
          checkActive()
        }
        granted = true
        initializeObservation()
        workerStarted()
        const state = setup()
        command.pause(ForkPausePoint.AFTER_GRANT, restore.snapshot.id, checkActivation)
        checkControl()
        if (!permit.await(state.runtimeState, checkFatal)) return command.activationFailed()
        checkActivation()
        const binding = bind(state)
        if (!binding) return command.activationFailed()
        if (wasi!.needsFilesystemExtension(req.module))
          installLibcProfile(wasi!, restore.snapshot.rooted)
        binding.snapshotInherited()
        const imports = prepareGuestImports(
          preview1Executor,
          binding.bindingsContext,
          binding.bindMemory,
        )
        if (!imports) return command.activationFailed()
        bindGuestInstance(instance, state.context, binding.bindMemory, perfNow())
        signalDispatcher!.enterCritical()
        checkActivation()
        binding.enter()
        command.bind(instance, {
          wasi: wasi!,
          client: runtimeProcess!,
          dispatcher: signalDispatcher!,
          imports,
          checkActive,
        })
      })
      if (code !== undefined) finish({ code: code ?? 0 })
      return
    }
    const startCommand = async () => {
      const { context, runtimeState } = initial!
      const binding = bind(initial!)
      if (!binding) return
      const { enter, bindMemory, bindingsContext, startClock, snapshotInherited } = binding
      const activeWasi = bindingsContext.wasi
      socketNetwork = await attachWorkerSockets(req.network, activeWasi, checkActive, checkIoActive)
      if (executor.kind !== "host") {
        await installWorkerLibcProfile(activeWasi, req.module, checkActive, req.threadEntry?.rooted)
        snapshotInherited()
      }
      // Exit sealed entry after bootstrap. Report this image's cleanup without replacing the winner.
      if (!permit.await(runtimeState, checkActive, binding.secondaryTask))
        return finish(req.threadEntry ? { threadReturned: true } : { code: 0 })
      if (executor.kind === "host") {
        // No realm error listeners: finish() reaps the identity, which only run() may allow
        // after it has stopped its helpers. Errors outside run() stay worker failures.
        finish({ code: await executor.run(hostProgramContext(bindingsContext, bindMemory, enter)) })
        return
      }
      // From its grant a thread image's failure is its process's outcome, as any image's is.
      started = req.threadEntry !== undefined
      /** Run the guest: a thread image enters `wasi_thread_start`, a main image its command. */
      const runGuest = async (
        guestWasi: Wasi,
        instance: WebAssembly.Instance,
        executionContext: ReturnType<typeof bindGuestInstance>,
      ): Promise<void> => {
        if (req.threadEntry) {
          finish(
            await runThreadEntry({
              continuation,
              wasi: guestWasi,
              instance,
              entry: req.threadEntry,
              parkLane: req.parkLane!,
              reportStarted: () => postToHost({ type: WorkerMessageType.THREAD_STARTED }),
              checkActive,
              entering: () => {
                startClock()
                parkWhileJobStopped()
                checkFatal()
              },
            }),
          )
          return
        }
        if (continuation) {
          const code = await continuation.complete(guestWasi.launch(instance, enter))
          finish({ code: code ?? 0 })
          return
        }
        const launched = launchGuest(executor, executionContext, instance, enter)
        if (!launched) return
        const { completion } = launched
        // Synchronous commands claim their result before guest-scheduled microtasks can run.
        finish({ code: typeof completion === "number" ? completion : await completion })
      }
      const instantiating = perfNow()
      const instanceImports = prepareGuestImports(executor, bindingsContext, bindMemory)
      if (instanceImports === undefined) return
      workerWrites?.checkpoint()
      const instance = await instantiateGuestModule(
        req.module,
        continuation?.imports(activeWasi.state.rootedSnapshot, instanceImports) ?? instanceImports,
        executor,
        bindingsContext,
        groupMember.memory,
        bindMemory,
        enter,
        startupCancelled,
        checkFatal,
      )
      if (done) return
      const executionContext = bindGuestInstance(instance, context, bindMemory, instantiating)
      await Promise.race([executor.instantiated?.(executionContext), startupCancelled])
      if (done) return
      continuation?.bind(instance, {
        wasi: activeWasi,
        client: runtimeProcess!,
        dispatcher: signalDispatcher!,
        imports: instanceImports,
        checkActive,
      })
      await runGuest(activeWasi, instance, executionContext)
    }
    await startCommand()
  } catch (error) {
    finishError(continuation?.failure(error) ?? error)
  } finally {
    try {
      await pendingFinish
    } finally {
      detachTerminalListeners(removeListener, host, onError, onRejection)
    }
  }
}

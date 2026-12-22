import { workerEntrypoints } from "./worker/image-lifetime.js"
import type { HiddenWake } from "./worker/wake.js"
import type { ContinuationCompletion, LiveBindings } from "./worker/continuation-types.js"
import type { DiagnosticDeadline } from "../core/control/diagnostic.ts"
import { terminalDiagnostic } from "../proc/owner/tty/codec.ts"
import { deliverWorkerFailure } from "./worker/stderr.ts"
import { reopenRoot } from "../core/wasi/constants.js"
import { memoryPublisher } from "../proc/directory/memory-pages.js"
import { preview1Executor } from "./worker/preview1.js"
import {
  bindWorkerGuestInstance,
  createWorkerStdioWriters,
  launchWorkerGuest,
  prepareWorkerGuestImports,
  runWorkerGuest,
} from "./worker/guest-launch.js"
import { relayedPipeWait } from "./worker/relayed-pipe-wait.js"
import { loadRelays } from "./worker/relays.js"
import { imageSignalClaim, threadSpawnNamespace, withThreadSpawn } from "./worker/thread-entry.js"
import {
  finishThreadImage as reportThreadImageFinished,
  settleThread,
} from "./worker/thread-end.js"
import { clearHeldGuest } from "./worker/held-guest.js"
import { forgetHandlerError } from "../core/control/handler-error.js"
export { preview1Executor } from "./worker/preview1.js"

import {
  validateObservationOutcome,
  checkProcessObservation,
  acquireObservedProcess,
  isProcessExecutionTerminated,
  type ProcessObserver,
} from "../proc/observation.js"
import { prepareGraphics } from "./display/prepare-graphics.js"
import type { GraphicsGuest } from "./gpu/guest.js"
import type { SharedControlAllocator } from "../memory/control.js"
import {
  adoptStdio,
  attachWorkerSockets,
  bindingTargets,
  captureNetworkPort,
  captureOperations,
  captureWorkerLaunch,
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
  type WorkerDevices,
  workerSignalProbe,
} from "./worker/process-bindings.js"
import { createWorkerMemorySampler, startStep } from "./worker/memory.js"
import {
  WorkerForkController,
  createWorkerSignalView,
  hasNonEmptyRecord,
  workerImportProfile,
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
import { type captureWorkerHost, createSleepCell } from "./worker/host-hooks.js"
import {
  attachGroupMember,
  createJobStopController,
  bindImageParks,
  instantiateGuestModule,
  noGroup,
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
  settledCheck,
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
  isVfsIdentityRevoked as isRevoked,
  revokeVfsIdentity as revokeFilesystem,
} from "../vfs/runtime-bridge.js"
import { type Wasi, WasiExit, type Stream } from "../core/index.js"
import { exitReason, guestOutcome } from "../core/control/guest-exit.js"
import type { TerminalOutputWriter } from "./terminal-output.js"
import {
  closeDiscardedStdio,
  disposeProcessDescriptors,
  hostOutputWriter,
  defaultDiagnosticTarget,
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
  loadBootstrapModules,
  installSupervisedWaits,
  takeLifetimeReady,
} from "./worker/dependencies.js"

import {
  atomicsStore,
  closePort,
  observeWorkerWrites,
  workerWrites,
  Int32ArrayConstructor,
  SetConstructor,
  rethrowStackExhaustion,
} from "../proc/intrinsics.ts"
import type { GuestOperationBinding } from "./operations/protocol.js"

import { awaitWorkerLifetime } from "../core/worker-exit-lock.js"
import { CompletionKind, WorkerMessageType } from "./worker/message-types.js"
import {
  describeWorkerError,
  cleanupReport,
  finishWorkerError,
  handleWorkerTerminalEvent,
  pollWasmFatal,
  reportFaultedWorker,
  workerCompletionMessage,
  workerFinishResult,
  workerTerminalResult,
} from "./worker/completion.js"
import {
  faultedResult,
  ForkPausePoint,
  RestoreKind,
  type RestoreSource,
  RuntimeWorkerSignal,
  type HostProgramExecutor,
  type RuntimeWorkerHost,
  type RuntimeWorkerRequest,
  type RuntimeWorkerState,
  type SleepMode,
  type WorkerBindingsContext,
  type WorkerBootstrapLoads,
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
  type WorkerBootstrapLoads,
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

export { preloadImage, preloadMain, preloadThread } from "./worker/dependencies.js"

export const { bootstrap, bootstrapPreview1, bootstrapObservedPreview1 } =
  workerEntrypoints(bootstrapAllocated)

function bindTerminalSignal(executor: {
  readonly terminalSignal?: (error: unknown) => number | undefined
}): ((error: unknown) => number | undefined) | undefined {
  if (typeof executor.terminalSignal !== "function") return undefined
  return (error: unknown) => executor.terminalSignal?.(error)
}

async function bootstrapAllocated<R extends RuntimeWorkerRequest>(
  req: R,
  executor: WorkerExecutor<R> | HostProgramExecutor<R>,
  host: RuntimeWorkerHost,
  { postToHost, addListener, removeListener }: ReturnType<typeof captureWorkerHost>,
  allocateShared: SharedControlAllocator,
  operations: GuestOperationBinding | undefined,
  loads: WorkerBootstrapLoads,
  devices: WorkerDevices,
  wake: HiddenWake | undefined,
): Promise<number | undefined> {
  const restore = req.continuation?.restore
  const workerStarted = () =>
    postToHost({ type: WorkerMessageType.PHASE, name: "worker-start", duration: 0 })
  if (!restore) workerStarted()
  const lifetimeReady = takeLifetimeReady(req.lifetime, postToHost)
  let sleepCommitted = false
  let started = false
  let granted = false
  const recording = operations ? await captureOperations(operations) : undefined
  const threadPark = req.parkLane ? new Int32ArrayConstructor(req.parkLane, 0, 1) : undefined
  const fs = new FilesystemClient(req.filesystem, threadPark, {
    onRequest: loads.onFilesystemRequest,
    loadRelay: loads.loadRelay,
    loadSyntheticRelay: loads.loadSyntheticRelay,
  })
  const threaded = isThreadedWorkerRequest(req)
  // The relays load beside the rest of bootstrap and install before the first adoption.
  const relays = loadRelays(fs, threaded || wake !== undefined)
  relays.catch(() => {})
  const background: (Promise<unknown> | undefined)[] = [lifetimeReady, relays]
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
  let isSettled: (() => boolean) | undefined
  const bindOutcome = (word: OutcomeWord | null) => {
    outcome = word
    isSettled = word ? settledCheck(word) : undefined
  }
  let observer: ProcessObserver | undefined
  let terminated = false
  let replaced = false
  let cleanExecUnwind = false
  let lastObservationFailure: unknown
  let deadline: DiagnosticDeadline | undefined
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
    if (wake?.hidden && winner) unwindRetired()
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
  /**
   * The owner refuses an image's requests only after the arbiter names the exec that replaces it,
   * and a dead process's only after its outcome is published: whoever ends a process publishes the
   * outcome first and only then revokes what its images use. So one read of the outcome decides.
   */
  const checkRefusal = () => {
    if (arbiter && permit.tid !== undefined && execOutlives(arbiter, permit.tid)) unwindReplaced()
    if (isSettled?.()) checkFatal()
  }
  const claimPublished = (
    outcome: OutcomeWord,
    result: Pick<ProcessExit, "kind" | "code">,
    diagnostic?: string,
    won?: () => void,
  ) => {
    const winner = claimThreadOutcome(
      outcome,
      result,
      permit.tid,
      () => {
        onClaim()
        won?.()
      },
      diagnostic,
    )
    if (!winner) {
      leaveReplaced()
      return undefined
    }
    localOutcome = winner
    if (req.runtimeProcess) wakeDirectory(req.runtimeProcess.directory)
    return localOutcome
  }
  /** Undefined when another thread's exec outlives this image, which then reports nothing. */
  const claim = (
    result: Pick<ProcessExit, "kind" | "code">,
    diagnostic?: string,
    won?: () => void,
  ): ProcessExit | undefined => {
    const selected = observedOutcome()
    if (selected) return selected
    try {
      if (outcome) return claimPublished(outcome, result, diagnostic, won)
    } catch (error) {
      detachCollectedProcess(error)
    }
    if (!req.runtimeProcess && !localOutcome && !terminated) won?.()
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
  let defaultTarget: ReturnType<typeof defaultDiagnosticTarget>
  let offerOutput: TerminalOutputWriter["tryWrite"] | undefined
  let pendingFinish: Promise<void> | undefined
  const stopWorker = (): void => {
    done = true
    cpuClock?.stop()
    // Terminal output and descriptor teardown can still block after guest execution ends.
    if (req.copyControl) observeWorkerWrites(undefined)
    cancellation.abort()
    cancelStartup()
  }
  const finish = (result: WorkerResult): void => {
    if (done) return
    stopWorker()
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
    let wonFailure = false
    const recordWin = () => {
      wonFailure = true
    }
    let winner: ProcessExit | null | undefined = null
    if (!terminated && !observationFailure) {
      winner =
        replacementFailure || runtimeDiagnostic || !executor.complete || startupFailure
          ? claim(ownResult, startupDiagnostic, recordWin)
          : settled
    }
    return {
      settled,
      observationFailure,
      runtimeDiagnostic: runtimeDiagnostic && wonFailure,
      lostFailure: runtimeDiagnostic && !wonFailure,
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
    if (wake?.hidden || sleepCommitted) return { kind: PosixTeardownKind.SLEEP_DETACH }
    if (threaded || terminated) return { kind: PosixTeardownKind.THREADED_PROCESS }
    if (isThreadMember || hasSpawnedThread) return { kind: PosixTeardownKind.THREAD_MEMBER }
    return { kind: PosixTeardownKind.PROCESS_EXIT }
  }
  const releaseWorkerResources = (
    settled: ProcessExit | null,
    attempt: (cleanup: () => void) => boolean,
  ) => {
    jobStop.clear()
    const teardown = processTeardown()
    const descriptorsReleased = attempt(() => {
      if (!wasi) {
        const streams = ownedStreams(ownedStdio)
        closeDiscardedStdio(streams, new SetConstructor())
        return
      }
      disposeProcessDescriptors(wasi, discardedStdio, teardown)
    })
    attempt(() => socketNetwork?.dispose())
    attempt(() => disposeKernelSockets(kernelSockets, releaseSocketLanePort))
    // Only a terminal authenticated before finish may authorize signaled graphics cleanup.
    attempt(() =>
      graphics
        ? graphics.dispose(settled?.kind === ProcessExitKind.SIGNALED)
        : releaseGraphicsPort(),
    )
    devices.dispose(settled?.kind === ProcessExitKind.SIGNALED, attempt)
    attempt(releaseNetworkPort)
    attempt(() => closeOptionalPort(req.processOwner?.kick))
    const filesystemReleased = attempt(() => {
      // Closing the adapter also releases cached directory handles. Sleep keeps the table live.
      if (teardown.kind === PosixTeardownKind.SLEEP_DETACH) return fs.client.close()
      fs.dispose()
    })
    wasi = null
    boundMemory = undefined
    process = undefined
    forkController = undefined
    signalDispatcher = undefined
    continuation = undefined
    hostOutput = undefined
    memorySampler = undefined
    socketNetwork = undefined
    kernelSockets = undefined
    graphics = undefined
    discardedStdio = []
    offerOutput = undefined
    clearHeldGuest()
    forgetHandlerError()
    return { descriptorsReleased, filesystemReleased }
  }
  // Neither a failed adoption nor a committed capture selects a logical exit.
  const detachSleep = (): void => {
    const { attempt, cleanupErrors } = cleanupReport(() => undefined)
    attempt(stopWorker)
    attempt(() => notifications?.dispose())
    attempt(() => groupMember.dispose())
    attempt(() => forkController?.dispose())
    releaseWorkerResources(null, attempt)
    runtimeProcess = null
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "sleep detach failed")
    if (sleepCommitted) postToHost({ type: WorkerMessageType.SLEEP_EXITED })
  }
  const finishCommand = (completion: ContinuationCompletion): void => {
    if (completion.kind === CompletionKind.EXIT) return finish({ code: completion.code ?? 0 })
    sleepCommitted = true
    detachSleep()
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
      if (!cleanupErrors.length && released) {
        if (replaced && !req.threadEntry && req.runtimeProcess !== undefined) {
          cleanExecUnwind = true
        }
        return
      }
      const message = cleanupErrors.join("\n") || "Worker replacement cleanup incomplete"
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
        settled: decision.lostFailure || settled !== null || (threaded && !claimed),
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
  const finishThreadImage = (result: WorkerResult): void => {
    jobStop.clear()
    reportThreadImageFinished(
      req.threadEntry!.launch,
      result,
      [
        () => notifications?.dispose(),
        () => forkController?.dispose(),
        () => wasi?.dropWatches(),
        () => wasi?.descriptors.forget(),
        () => disposeKernelSockets(kernelSockets, releaseSocketLanePort),
        () => (graphics ? graphics.detach() : releaseGraphicsPort()),
        () => devices.detach(),
        () => closeOptionalPort(req.processOwner?.kick),
        () => fs.dispose(),
      ],
      postToHost,
    )
  }
  const deliverFailure = (error: unknown, report: ReturnType<typeof cleanupReport>) =>
    deliverWorkerFailure(error, report, {
      fs,
      wasi,
      revoked,
      diagnosticClock: loads.diagnosticClock,
      createTerminal:
        req.processOwner && req.runtimeProcess
          ? (next) =>
              terminalDiagnostic(req.processOwner!, req.runtimeProcess!, threadPark, next, () =>
                fs.client.diagnosticAdmitted(),
              )
          : undefined,
      offerOutput,
      postToHost,
      defaultTarget,
      pendingLanding: forkController?.hasPendingLanding === true,
      onDeadline: (next) => {
        deadline = next
      },
    })
  const finishOwned = async (result: WorkerResult): Promise<void> => {
    if (req.threadEntry && ("threadReturned" in result || !started)) {
      finishThreadImage(result)
      return
    }
    if (faultedResult(result)) {
      reportFaultedWorker(result, selectCompletion, publishCompletion, (signal) =>
        claim({ kind: ProcessExitKind.SIGNALED, code: signal }),
      )
      return
    }
    const decision = selectCompletion(result)
    const { settled, winner, runtimeDiagnostic, replacementFailure, startupFailure } = decision
    const report = cleanupReport(() => deadline?.unresolved)
    const { attempt, collect, cleanupErrors } = report
    attempt(() => notifications?.dispose())
    // The page reclaims group memory only after this agent physically stops.
    attempt(() => groupMember.dispose())
    if (runtimeDiagnostic && "error" in result) await deliverFailure(result.error, report)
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
    if (deadline?.unresolved) collect(deadline.unresolved)
    publishCompletion(
      result,
      decision,
      descriptorsReleased && filesystemReleased && !deadline?.unresolved,
      cleanupErrors,
      attempt,
    )
    runtimeProcess = null
  }
  /**
   * What `error` stands for. Before entry nothing the guest did can have ended it. A fork child
   * resumes deep in its parent's calls, so there its stack can run out from the grant on.
   */
  const endedBy = (error: unknown): unknown =>
    started || (granted && req.continuation?.restore) ? guestOutcome(error) : exitReason(error)
  const terminalSignal = bindTerminalSignal(executor)
  const terminalResult = (error: unknown): Extract<WorkerResult, { code: number }> | null =>
    workerTerminalResult(error, processSignalExit, terminalSignal)
  const markTerminated = () => {
    terminated = true
  }
  const finishError = (thrown: unknown): void => {
    if (sleepCommitted) throw thrown
    if (wake?.hidden) {
      wake.poison(thrown)
      detachSleep()
      throw thrown
    }
    finishWorkerError({
      error: endedBy(thrown),
      observer,
      terminalResult,
      markTerminated,
      recordLocalOutcome: (result) => {
        localOutcome = result
      },
      finish,
    })
  }
  const onError = (event: WorkerTerminalEvent) =>
    handleWorkerTerminalEvent({
      event,
      rawError: event.error,
      endedBy,
      observer,
      terminalResult,
      markTerminated,
      finish,
    })
  const onRejection = (event: WorkerTerminalEvent) =>
    handleWorkerTerminalEvent({
      event,
      rawError: event.reason,
      endedBy,
      observer,
      terminalResult,
      markTerminated,
      finish,
    })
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
    bindOutcome(sharedOutcome || isolated ? outcomeWord(sharedOutcome) : null)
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
      bindOutcome(runtimeState.signals.outcome)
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
  const executorStartupOptions = (initial: { context: WorkerSetupContext<R> } | undefined) => {
    // A hidden restore binds its live context only after the owner's grant.
    if (!initial) return { env: req.env, namespaces: undefined }
    const { context } = initial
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
  ): WebAssembly.Imports | undefined =>
    prepareWorkerGuestImports({
      module: req.module,
      wasi: wasi!,
      groupMember,
      memorySampler,
      executor,
      bindingsContext,
      bindMemory,
      isDone: () => done,
    })
  const bindGuestInstance = (
    instance: WebAssembly.Instance,
    context: WorkerSetupContext<R>,
    bindMemory: (memory: WebAssembly.Memory) => void,
    instantiating: number,
  ): WorkerExecutionContext<R> =>
    bindWorkerGuestInstance({
      instance,
      context,
      wasi: wasi!,
      process,
      groupMember,
      signalDispatcher,
      bindMemory,
      checkActive,
      postToHost,
      durationMs: perfNow() - instantiating,
    })
  const launchGuest = (
    executor: WorkerExecutor<R>,
    executionContext: WorkerExecutionContext<R>,
    instance: WebAssembly.Instance,
    enter: () => void,
  ) =>
    launchWorkerGuest({
      executor,
      executionContext,
      instance,
      wasi: wasi!,
      host,
      addListener,
      onError,
      onRejection,
      enter,
      checkActive,
      isDone: () => done,
    })
  let continuation: import("./worker/continuation.js").CommandContinuation | undefined
  const canSleep = () =>
    !isThreadMember &&
    !forkController?.inChildMode &&
    !forkController?.hasPendingLanding &&
    arbiter !== undefined &&
    readArbiter(arbiter).kind === ArbiterState.RUNNING
  try {
    if (!restore) initializeObservation()
    wake?.validate(req)
    graphics = await prepareGraphics(req, () => boundMemory, checkActive)
    const modules = loadBootstrapModules(req, executor, loads, background)
    const runtime = modules.processModules ? await modules.processModules.client : null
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
      hostOutput = hostOutputWriter(
        req.terminalOutput,
        {
          checkActive,
          interrupted: workerInterrupted ?? (() => false),
          doorbell: () => postToHost({ type: WorkerMessageType.TERMINAL_OUTPUT }),
        },
        (offer) => {
          offerOutput = offer
        },
      )
      const initial = initialStdio(
        runtimeState,
        ownedStdio,
        checkActive,
        hostOutput,
        req.runtimeProcess,
        req.threadEntry !== undefined,
      )
      const stdio = initial.stdio
      discardedStdio = initial.discarded
      const { output, post } = createWorkerStdioWriters({
        checkActive,
        hostOutput,
        postToHost,
        getWasi: () => wasi,
        stdio,
        fs,
      })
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
        signalDispatcher,
        stdio,
        identity,
        output,
        post,
        interrupt,
      }
    }
    const initial = restore ? undefined : setup()
    const imports = workerImportProfile(req.module)
    if (devices.needed(imports)) {
      await devices.prepare(imports, () => boundMemory, checkActive, initial)
    }
    await awaitWorkerLifetime(lifetimeReady, startupCancelled)
    const settings = executorStartupOptions(initial)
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
    const waits = await modules.supervisedWaits
    const sleep = await modules.sleep
    const installRelays = await relays.catch((error: unknown) => {
      // A hidden restore must fail before READY. Ordinary startup reports failure at
      // installation, after WASI has taken ownership of the launch descriptors.
      if (restore) throw error
      return () => {
        throw error
      }
    })
    const socketModule = req.socketLane ? await import("./worker/socket-abi.js") : undefined
    const hostModules = await modules.processModules?.host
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
        imports,
        hasProcessOwner: req.processOwner !== undefined,
        hasMemoryGroup: req.memoryGroup !== undefined,
        hasLinkPlan: "linkPlan" in req,
        hasGraphics: req.graphics !== undefined,
        hasAudio: devices.hasAudio,
        hasMedia: devices.hasMedia,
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
        isDiagnosticWrite: () => deadline?.writingStream === true,
        signalClaim,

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
        devices,
        netImports,
        processImports,
        signalDispatcher,
        raiseSigpipe,
        cpuClock: () => cpuClock,
      })
      defaultTarget = defaultDiagnosticTarget(wasi.descriptors, stdio)
      wake?.restoreDescriptions(wasi)
      installRelays(
        wasi.descriptors,
        relayedPipeWait(runtimeState, allocateShared, checkActive, workerInterrupted, threaded),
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
        if (threaded) installRuntimeTerminals(wasi.descriptors, hostOutput, checkActive)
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
            controlGrant: req.controlGrant,
            ...(req.execCompletion ? { execCompletion: req.execCompletion } : {}),
            postMessage: (message) => postToHost(message),
            checkActive,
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
        else if (!wake) runtimeProcess.installBindings()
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
          wasi,
          sleep: continuation?.sleep,
          sleepImports: sleep?.createSleepImports,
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
          inherited = wake ? wake.rebind(fs, wasi!) : wasi!.descriptors.inheritable()
        },
      }
    }
    if (modules.continuation) {
      const { CommandContinuation } = await modules.continuation
      continuation = new CommandContinuation(req, postToHost, sleep?.WorkerSleep)
    }
    const resume = async (restore: RestoreSource) => {
      if (!continuation) throw new ExecutableFormatError("restore requires a prepared command")
      const [{ restoreCommand, restoreSleep }, libcProfile] = await Promise.all([
        modules.restore!,
        modules.libcProfile,
      ])
      const command = continuation
      const prepareBindings = (instance: WebAssembly.Instance, state: ReturnType<typeof setup>) => {
        const binding = bind(state)
        if (!binding) return command.activationFailed()
        if (wasi!.needsFilesystemExtension(req.module))
          libcProfile?.installLibcProfile(wasi!, restore.snapshot.rooted)
        binding.snapshotInherited()
        const imports = prepareGuestImports(
          preview1Executor,
          binding.bindingsContext,
          binding.bindMemory,
        )
        if (!imports) return command.activationFailed()
        bindGuestInstance(instance, state.context, binding.bindMemory, perfNow())
        const live: LiveBindings = {
          wasi: wasi!,
          client: runtimeProcess!,
          dispatcher: signalDispatcher!,
          imports,
          checkActive,
          canSleep,
          startWakeClock: binding.startClock,
        }
        return { live, enter: binding.enter }
      }
      if (restore.kind === RestoreKind.SLEEP) {
        const stage = (instance: WebAssembly.Instance) => {
          initializeObservation()
          workerStarted()
          return prepareBindings(instance, setup()).live
        }
        const adopt = () => {
          permit.adoptWake()
          granted = true
          started = true
        }
        finishCommand(restoreSleep(command, wake!, stage, adopt))
        return
      }
      const completion = await restoreCommand(command, restore, (instance, checkControl) => {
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
        const { live, enter } = prepareBindings(instance, state)
        signalDispatcher!.enterCritical()
        checkActivation()
        enter()
        command.bind(instance, live)
      })
      if (completion) finishCommand(completion)
    }
    if (restore) {
      await resume(restore)
    } else {
      const startCommand = async () => {
        const { context, runtimeState } = initial!
        const binding = bind(initial!)
        if (!binding) return
        const { enter, bindMemory, bindingsContext, startClock, snapshotInherited } = binding
        const activeWasi = bindingsContext.wasi
        socketNetwork = await attachWorkerSockets(req.network, activeWasi, checkActive)
        if (executor.kind !== "host") {
          await installWorkerLibcProfile(
            activeWasi,
            req.module,
            checkActive,
            req.threadEntry?.rooted,
            modules.libcProfile,
          )
          snapshotInherited()
        }
        // Exit sealed entry after bootstrap. Report this image's cleanup without replacing the winner.
        if (!permit.await(runtimeState, checkActive, binding.secondaryTask))
          return finish(req.threadEntry ? { threadReturned: true } : { code: 0 })
        if (executor.kind === "host") {
          // No realm error listeners: finish() reaps the identity, which only run() may allow
          // after it has stopped its helpers. Errors outside run() stay worker failures.
          finish({
            code: await executor.run(hostProgramContext(bindingsContext, bindMemory, enter)),
          })
          return
        }
        // From its grant a thread image's failure is its process's outcome, as any image's is.
        started = req.threadEntry !== undefined
        const instantiating = perfNow()
        const instanceImports = prepareGuestImports(executor, bindingsContext, bindMemory)
        if (instanceImports === undefined) return
        workerWrites?.checkpoint()
        const instance = await instantiateGuestModule(
          req.module,
          continuation?.imports(activeWasi.state.rootedSnapshot, instanceImports) ??
            instanceImports,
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
          canSleep,
        })
        await runWorkerGuest({
          req,
          continuation,
          wasi: activeWasi,
          instance,
          executionContext,
          enter,
          launchGuest: () => launchGuest(executor, executionContext, instance, enter),
          finish,
          finishCommand,
          postToHost,
          checkActive,
          checkFatal,
          startClock,
          parkWhileJobStopped,
        })
      }
      await startCommand()
    }
  } catch (error) {
    finishError(continuation?.failure(error) ?? error)
  } finally {
    try {
      await pendingFinish
      await settleThread(req, background, cleanExecUnwind)
    } finally {
      detachTerminalListeners(removeListener, host, onError, onRejection)
    }
  }
  return cleanExecUnwind ? req.runtimeProcess?.generation : undefined
}

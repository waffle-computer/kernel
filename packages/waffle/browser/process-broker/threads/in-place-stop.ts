import { participates } from "./sleep-control.js"
import { SLEEP_CONTROL_BYTES } from "../../../core/control/sleep.js"
import { bytes } from "../../../memory/reservations.js"
import { WasmImportModule } from "../../../memory/wasm-format.js"
import type { RuntimeReservations } from "../../../memory/reservations.js"
import { sharedArrayBufferMaxByteLength } from "../../../proc/intrinsics/host.js"
import type { ResolvedExecutable } from "../../../proc/registry.js"
import { ImagePhase, type ProcessRecord, type ProcessTable } from "../../../proc/table.js"
import type { WorkerProcessBroker } from "../../../proc/worker-broker.js"
import {
  workerProcessDirectoryId,
  type WorkerProcessTransport,
} from "../../../proc/worker-client.js"
import { untilAborted } from "../../../core/control/until-aborted.js"
import type { VfsIdentity as FilesystemIdentity } from "../../../vfs/runtime-bridge.js"
import { isBuiltinPreview1Source, type WorkerSource } from "../../worker/source.js"
import type { ProcessFilesystem } from "../contracts.js"
import { filesystemIdentity } from "../descriptor-transport.js"
import {
  createEndedWorkerStop,
  createInPlaceHandoff,
  createMainWorkerRecord,
  expectedInPlaceNextBytes,
  exposeMainWorkerCharges,
  fitsInPlaceMappedBytes,
  hasEligibleInPlacePrivateMemory,
  IN_PLACE_UNWIND_MS,
  InPlaceHandoffState,
  isInPlaceTargetEligible,
  watchIdleMainWorker,
  type EndedWorkerStop,
  type InPlaceHandoff,
} from "../exec/in-place.js"
import type { InPlaceExecCandidate } from "../worker-plan.js"
import type { ExecUnwindWait, ImageHost, MainWorkerRecord, RuntimeChild } from "../image-records.js"
import type { MappedDirectories } from "../mapped-directories.js"
import { settleStop } from "../native-consumers.js"
import type { PipeReturns } from "../pipes/returns.js"
import type { HeldLifetimes } from "../retirement/held-lifetimes.js"
import type { SocketLaneManager } from "../socket-lanes.js"
import type { TerminalOutputs } from "../terminal-outputs.js"
import { mappedBytesLimit } from "../workers/stop-drain.js"
import { hasHardware } from "./hardware-attachment.js"
import { inPlaceAttachShapes, type MainImageLauncher } from "./main-launch.js"
import { MAIN_THREAD, mainAttachmentDrain, revokeMainAttachments } from "./main-revocation.js"

export interface InPlacePlanHost {
  readonly main: Pick<MainImageLauncher, "planCompanion">
  readonly filesystem: ProcessFilesystem
  readonly table: ProcessTable
  readonly reservations: RuntimeReservations
  readonly preview1Worker?: () => WorkerSource
  readonly socketLanes: SocketLaneManager
  readonly terminalOutputs: TerminalOutputs
  readonly children: Map<number, RuntimeChild>
  readonly pendingInPlace: Map<number, InPlaceHandoff>
  readonly activeHandoffs: Set<InPlaceHandoff>
  currentChild(child: RuntimeChild): boolean
  processesPrivate(): boolean
  canReuseInPlace(source: WorkerProcessTransport, successor: WorkerProcessTransport): boolean
}

function hasThreadSibling(table: ProcessTable, pid: number, logicalPid: number): boolean {
  for (const other of table.values()) {
    if (
      other.pid !== pid &&
      other.processKind === "thread" &&
      other.processIdentity.pid === logicalPid
    ) {
      return true
    }
  }
  return false
}

// No successor grant exists before exec commit. Reserve a fresh Worker when
// the target imports a selected service outside the in-place attach plan.
function targetMayUseHardware(
  { commandAudio, commandMedia }: ProcessRecord,
  target: WebAssembly.Module,
): boolean {
  if (commandAudio === undefined && commandMedia === undefined) return false
  for (const { module } of WebAssembly.Module.imports(target)) {
    if (module === WasmImportModule.RuntimeAudio && commandAudio !== undefined) return true
    if (module === WasmImportModule.RuntimeMedia && commandMedia !== undefined) return true
  }
  return false
}

function canHandOffInPlace(
  host: InPlacePlanHost,
  pid: number,
  child: RuntimeChild | undefined,
  target: WebAssembly.Module,
): child is RuntimeChild {
  if (!child || !child.builtinPreview1) return false
  if (child.sharedGuest || child.group || child.graphics || hasHardware(child)) return false
  if (!hasEligibleInPlacePrivateMemory(child.launchMemories)) return false
  if (child.stopped || child.stopping || child.failed || child.replacing) return false
  if (
    !child.workerImage?.acquired ||
    !child.workerImage.posted ||
    !child.workerImage.exitProvable
  ) {
    return false
  }
  if (!child.attachments?.canEnd(MAIN_THREAD)) return false
  if (
    !host.filesystem.endLane ||
    !host.filesystem.revokeLane ||
    !host.filesystem.retirePredecessor
  ) {
    return false
  }
  const record = host.table.get(pid)
  if (record?.processKind !== "process" || !host.currentChild(child)) return false
  if (record.image.phase !== ImagePhase.CURRENT || record.image.generation !== child.generation) {
    return false
  }
  if (record.image.request?.worker || targetMayUseHardware(record, target)) return false
  return !hasThreadSibling(host.table, pid, record.processIdentity.pid)
}

/**
 * Checks all 5 eligibility gates for reusing Worker #1 in place on a single-threaded
 * private-memory `execve`, returning the exact pre-seal attach shapes and handoff factory.
 */
export function planInPlaceExec(
  host: InPlacePlanHost,
  pid: number,
  resolved: ResolvedExecutable,
  transport: WorkerProcessTransport,
): InPlaceExecCandidate | undefined {
  if (!isInPlaceTargetEligible(resolved)) return undefined
  const execSource = host.preview1Worker?.()
  if (!execSource || !isBuiltinPreview1Source(execSource)) return undefined
  const child = host.children.get(pid)
  if (!canHandOffInPlace(host, pid, child, resolved.module)) return undefined
  const sourceTransport = child.transport
  if (!host.canReuseInPlace(sourceTransport, transport)) return undefined
  const filesystem = filesystemIdentity(transport)
  const hasOwner = child.ownerImage !== undefined
  const needsSocketLane = host.socketLanes.willNeedLane(resolved.module, transport, filesystem)
  const companion =
    hasOwner && resolved.interruptible ? host.main.planCompanion(resolved.module) : undefined
  const sleepBytes =
    hasOwner && resolved.interruptible && participates(resolved.module) ? SLEEP_CONTROL_BYTES : 0
  const limit = mappedBytesLimit(host.reservations)
  const expectedNext = expectedInPlaceNextBytes({
    workerRecord: child.workerRecord,
    transport,
    hasOwner,
    needsSocketLane,
    companionTransferBytes: companion?.transferBytes ?? 0,
    sleepBytes,
    limit,
  })
  if (!fitsInPlaceMappedBytes(child.workerRecord, expectedNext, limit)) return undefined
  const rootPid = child.identity.rootPid
  const attachShapes = inPlaceAttachShapes({
    hasOwner,
    hasTerminalBudget: host.terminalOutputs.hasBudget(rootPid),
    needsNotifications: true,
    needsSocketLane,
  })
  if (sleepBytes) attachShapes.push({ kind: "fixed-buffer", length: bytes(sleepBytes) })
  return {
    attachShapes,
    companion,
    createHandoff: (attachHeadroom) => {
      const handoff = createInPlaceHandoff({
        sourcePid: pid,
        sourceGeneration: child.generation,
        rootPid,
        attachHeadroom,
        canReuse: () => host.canReuseInPlace(sourceTransport, transport),
        exposeOnEvict: () => !host.processesPrivate(),
        acquireTerminalBudget: () => host.terminalOutputs.holdBudget(rootPid),
        onHeld: (active) => host.activeHandoffs.add(active),
        onReleased: (active) => host.activeHandoffs.delete(active),
        onUnregisterPending: (pending) => {
          if (host.pendingInPlace.get(pid) === pending) host.pendingInPlace.delete(pid)
        },
      })
      host.pendingInPlace.set(pid, handoff)
      return handoff
    },
  }
}

export interface InPlaceStopHost {
  readonly filesystem: ProcessFilesystem
  readonly transport: WorkerProcessBroker
  readonly pipeReturns: PipeReturns
  readonly directories: MappedDirectories
  readonly lifetimes: HeldLifetimes
  readonly terminalOutputs: TerminalOutputs
  readonly host: ImageHost
  readonly children: Map<number, RuntimeChild>
  readonly imageStops: Map<number, Promise<void>>
  lanesStopped(pid: number, identity: Pick<FilesystemIdentity, "contextKey">, proven: boolean): void
  imageFence(child: RuntimeChild): Promise<void>
  disposeNetwork(child: RuntimeChild): void
  stopNotifications(child: RuntimeChild, errors: unknown[]): Promise<boolean>
  runStopPhysical(child: RuntimeChild, replacing: boolean): Promise<void>
  processesPrivate(): boolean
}

interface UnwindPhaseResult {
  readonly ok: boolean
  readonly error?: unknown
}

interface UnwindTracker {
  readonly settled: Promise<void>
  readonly unwound: () => boolean
  readonly failure: () => { readonly error: unknown } | undefined
  readonly hasFailed: () => boolean
  dispose(): void
}

function startUnwindTracker(
  deps: InPlaceStopHost,
  child: RuntimeChild,
  signal: AbortSignal,
): UnwindTracker {
  let unwound = false
  let unwindFailure: { readonly error: unknown } | undefined = child.idleFailure
  const settled = Promise.withResolvers<void>()
  const failUnwind = (error: unknown): void => {
    unwindFailure ??= { error }
    settled.resolve()
  }
  const timeoutMs = deps.host.continuationHooks?.()?.stopUnwindMs ?? IN_PLACE_UNWIND_MS
  const timer = setTimeout(() => {
    if (!unwound) failUnwind(new Error("in-place exec unwind failed"))
  }, timeoutMs)
  const unwind: ExecUnwindWait = {
    acknowledge(generation: number): void {
      if (generation !== child.generation || unwound) return
      unwound = true
      clearTimeout(timer)
      settled.resolve()
    },
    fail: failUnwind,
  }
  child.execUnwind = unwind
  const onAbort = () => failUnwind(new Error("in-place exec unwind aborted"))
  signal.addEventListener("abort", onAbort, { once: true })
  if (child.failed || child.idleFailure || signal.aborted) {
    failUnwind(child.idleFailure?.error ?? new Error("in-place exec unwind failed"))
  }
  return {
    settled: settled.promise,
    unwound: () => unwound,
    failure: () => unwindFailure ?? child.idleFailure,
    hasFailed: () =>
      unwindFailure !== undefined ||
      child.idleFailure !== undefined ||
      child.failed ||
      signal.aborted ||
      deps.host.suspended(),
    dispose(): void {
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
      if (child.execUnwind === unwind) child.execUnwind = undefined
    },
  }
}

async function waitForCleanUnwind(
  deps: InPlaceStopHost,
  child: RuntimeChild,
  handoff: InPlaceHandoff,
  signal: AbortSignal,
): Promise<UnwindPhaseResult> {
  const tracker = startUnwindTracker(deps, child, signal)
  const errors: unknown[] = []
  try {
    child.companionResponder?.close()
    await child.launch.pending?.acquired
    deps.host.revokeExecAccess(
      child.context.pid,
      workerProcessDirectoryId(child.transport),
      child.generation,
    )
    await settleStop(() => deps.imageFence(child), errors)
    deps.disposeNetwork(child)
    if (!child.revoked) await settleStop(() => revokeMainAttachments(child), errors)
    if (child.notifications) await deps.stopNotifications(child, errors)
    await tracker.settled
    const ok =
      tracker.unwound() &&
      !tracker.hasFailed() &&
      errors.length === 0 &&
      handoff.state === InPlaceHandoffState.EMPTY &&
      child.workerImage?.exitProvable === true
    if (!ok) {
      return {
        ok: false,
        error: tracker.failure()?.error ?? errors[0] ?? new Error("in-place exec unwind failed"),
      }
    }
    await settleStop(
      () => child.controllerStopping?.pending ?? child.capturedControllerStop?.(),
      errors,
    )
    await settleStop(() => child.cleanup?.(), errors)
    if (errors.length > 0 || tracker.hasFailed()) {
      return {
        ok: false,
        error: tracker.failure()?.error ?? errors[0] ?? new Error("in-place exec cleanup failed"),
      }
    }
    return { ok: true }
  } finally {
    tracker.dispose()
  }
}

function retainGenerationCharges(
  deps: InPlaceStopHost,
  child: RuntimeChild,
  workerRecord: MainWorkerRecord,
): void {
  const pid = child.context.pid
  const detached = child.workerImage!.detachExitObserver()
  const directory = child.identity.directory
  const directoryToken = child.directoryToken
  const rootPid = child.identity.rootPid
  const lifetime = child.transport.lifetime
  const contextKey = child.filesystem.contextKey
  const settleOutput = child.settleOutput
  child.settleOutput = undefined
  const imageControls = child.imageControls
  child.imageControls = undefined
  const notificationHold = child.notificationHold
  child.notificationHold = undefined

  workerRecord.charges.push(
    (proven) => detached.settleTicket(proven),
    (proven) => deps.directories.stopped(directory, directoryToken, proven),
    (proven) => {
      if (proven) deps.pipeReturns.imageStopped(rootPid, directoryToken)
      else deps.pipeReturns.imageUnproven(rootPid, directoryToken)
    },
    (proven) => deps.lifetimes.workerStopped(lifetime, proven),
    (proven) => deps.lanesStopped(pid, { contextKey }, proven),
  )
  if (settleOutput) workerRecord.charges.push(settleOutput)
  if (imageControls) {
    workerRecord.expose.push(() => imageControls.expose())
    workerRecord.charges.push((proven) => imageControls.settle(proven))
  }
  if (notificationHold) {
    workerRecord.expose.push(() => notificationHold.expose())
    workerRecord.charges.push((proven) => notificationHold.settleGuest(proven))
  }
  for (const charge of child.attachments!.end(MAIN_THREAD)) {
    workerRecord.charges.push(charge)
  }
  child.attachments!.retire()
}

function retireOutgoingState(deps: InPlaceStopHost, child: RuntimeChild): void {
  child.stopped = true
  child.companionResponder?.close()
  child.continuationPin?.release()
  child.controllerNativeStop?.imageReturned()
  child.output?.retire()
  deps.terminalOutputs.service(child.identity.rootPid)
  deps.host.retireController(child.context.pid, child.controller)
  child.adapter = undefined
}

async function endFilesystemContext(
  deps: InPlaceStopHost,
  child: RuntimeChild,
  workerRecord: MainWorkerRecord,
  handoff: InPlaceHandoff,
  signal: AbortSignal,
  canContinue: () => boolean,
): Promise<unknown> {
  try {
    const unmapped = await deps.filesystem.endLane!(child.filesystem)
    workerRecord.charges.push((proven) => {
      if (proven) unmapped()
    })
    if (!canContinue() || handoff.state !== InPlaceHandoffState.EMPTY) return undefined
    const successor = deps.transport.execSuccessor(child.context.pid)
    if (!successor) throw new Error("exec lost its successor before context retirement")
    await deps.filesystem.retirePredecessor!(
      child.filesystem,
      filesystemIdentity(successor).contextKey,
      signal,
    )
    return undefined
  } catch (error) {
    return error
  }
}

/**
 * Waits for the old Worker to leave its slot. A cancelled exec launches nothing, so it waits only
 * until the host took the stop: a stopped Worker may never leave.
 */
async function oldWorkerLeft(stop: EndedWorkerStop, signal: AbortSignal): Promise<void> {
  try {
    await untilAborted(stop.exited, signal)
  } catch (error) {
    if (!signal.aborted) throw error
    await stop.stopped
  }
}

async function stopRetiredForExposure(
  deps: InPlaceStopHost,
  child: RuntimeChild,
  handoff: InPlaceHandoff,
  workerRecord: MainWorkerRecord,
  stopIdle: () => EndedWorkerStop,
  adapter: RuntimeChild["adapter"],
  signal: AbortSignal,
): Promise<void> {
  const pid = child.context.pid
  if (!deps.processesPrivate()) exposeMainWorkerCharges(workerRecord)
  child.workerRecord = undefined
  void handoff.evictForExposure()
  try {
    await oldWorkerLeft(stopIdle(), signal)
  } finally {
    await settleStop(() => adapter?.terminate(), [])
    if (deps.children.get(pid) === child) deps.children.delete(pid)
  }
}

/**
 * Unwinds an eligible single-threaded private-memory main image in place and hands its live
 * Worker over into `handoff`'s 4-state slot (`EMPTY -> HELD`), or physically stops Worker #1
 * once on any unwind failure, timeout, cancellation, idle failure, exposure, or VFS rejection.
 */
export async function runInPlaceStopReplacing(
  deps: InPlaceStopHost,
  child: RuntimeChild,
  handoff: InPlaceHandoff,
  signal: AbortSignal,
): Promise<void> {
  const pid = child.context.pid
  let replacementError: unknown

  const execute = async (): Promise<void> => {
    child.replacing = true
    handoff.holdTerminalBudget()
    const phase = await waitForCleanUnwind(deps, child, handoff, signal)
    if (!phase.ok) {
      void handoff.close()
      await deps.runStopPhysical(child, true)
      if (!signal.aborted) replacementError = phase.error
      return
    }
    const workerRecord = child.workerRecord ?? createMainWorkerRecord(child.physicalWorker)
    child.workerRecord = workerRecord
    workerRecord.largestGeneration = Math.max(
      workerRecord.largestGeneration,
      workerRecord.mappedBytes - workerRecord.earlierBytes,
    )
    workerRecord.earlierBytes = workerRecord.mappedBytes

    const drain = mainAttachmentDrain(deps.host, child)
    workerRecord.late = workerRecord.late.concat(drain ?? []).filter(({ pending }) => pending())
    child.workerImage!.endThread()
    retainGenerationCharges(deps, child, workerRecord)
    const prepared = child.workerImage!.handOver()
    const adapter = child.adapter
    retireOutgoingState(deps, child)

    let idleFailed = child.idleFailure !== undefined
    let idleError: unknown = child.idleFailure?.error
    const idleWatch = watchIdleMainWorker(prepared, (error) => {
      idleFailed = true
      idleError = error
    })
    const stopIdle = createEndedWorkerStop(prepared.worker, prepared.exit, workerRecord, (proven) =>
      deps.pipeReturns.workerExited(workerRecord.physicalKey, proven),
    )
    const canContinue = () =>
      !signal.aborted && !idleFailed && !deps.host.suspended() && !prepared.exit.settled

    const fsError = await endFilesystemContext(
      deps,
      child,
      workerRecord,
      handoff,
      signal,
      canContinue,
    )
    if (fsError === undefined && canContinue() && !handoff.canReuse()) {
      idleWatch.stop()
      await stopRetiredForExposure(deps, child, handoff, workerRecord, stopIdle, adapter, signal)
      return
    }
    // One synchronous transfer-or-stop step: either transfer into the live EMPTY slot before
    // removing `child`, or physically terminate Worker #1 inside `stopReplacing()` before returning.
    const transferred =
      fsError === undefined &&
      canContinue() &&
      handoff.acceptIdle({
        prepared,
        workerRecord,
        stopIdle,
        stopIdleWatch: () => idleWatch.stop(),
      })
    child.workerRecord = undefined
    if (transferred) {
      idleWatch.setOnFail((error) => handoff.failIdle(error))
      // `imageStops` keeps this stop until a new program launches, so a process that ends first can
      // still return its native consumer.
      if (deps.children.get(pid) === child) deps.children.delete(pid)
      // Retire the outgoing `ownLaunch` registration now that `child.stopped` is true and the
      // Worker transferred, releasing `physicalStops` without touching Worker #1 or gen + 1.
      if (adapter) await adapter.terminate()
      return
    }
    idleWatch.stop()
    try {
      await oldWorkerLeft(stopIdle(), signal)
    } finally {
      await settleStop(() => adapter?.terminate(), [])
      if (deps.children.get(pid) === child) deps.children.delete(pid)
    }
    if (signal.aborted) return
    replacementError = fsError ?? idleError ?? new Error("in-place exec Worker transfer aborted")
  }

  child.stopping = execute()
  deps.imageStops.set(pid, child.stopping)
  await child.stopping
  if (replacementError !== undefined) throw replacementError
}

/** Tracks additional shared-control bytes mapped into a built-in main Worker across generations. */
export function recordMainControlBytes(
  child: Pick<RuntimeChild, "workerRecord">,
  buffer: SharedArrayBuffer,
): void {
  if (!child.workerRecord) return
  child.workerRecord.mappedBytes += sharedArrayBufferMaxByteLength(buffer)
}

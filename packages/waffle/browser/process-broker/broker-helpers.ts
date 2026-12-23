import type { ProcessSupervisor } from "../../proc/supervisor.js"
import type { AdapterLaunches } from "./adapter-launches.js"
import type { GroupMembership } from "./group-membership.js"
import { graphicsPolicy } from "./graphics-launch.js"
import type { OwnerRoots } from "./owner-roots.js"
import type { ProcessControllers } from "./process-controllers.js"
import type { RootDirectories } from "./root-directories.js"
import type { SignalDispatch } from "./signal-dispatch.js"
import type { StartupDiagnostics } from "./startup-diagnostics.js"
import { idleRoom } from "./threads/memory-room.js"
import type { CompanionModuleCache } from "../../interrupt/companion-store.js"
import type { RestorePageMessage } from "../../proc/owner/service-messages.js"
import type { RestoreStep } from "../../proc/owner/message-types.js"
import type { ContinuationHooks } from "./continuation/hooks.js"
import type { RestoreLauncher } from "./continuation/launch.js"
import type { ProcessImages } from "./process-images.js"
import type { SpawnReceipts } from "./spawn-receipts.js"
import { isMainSpareEligible } from "./threads/main-launch.js"
import { reportBrokerError } from "./threads/park.js"
import type { ReadyWorkerPool } from "./worker-pool.js"
import type { MemberLease } from "../../group/state.js"
import { directoryProcesses, directoryReaperPid } from "../../proc/directory.js"
import { joinStarted, type StartedPart } from "../../proc/supervisor/join-started.js"
import type { SpawnFinalizer } from "../../proc/supervisor/spawn-finalizer.js"
import { ProcOperation } from "../../proc/owner/proc-operation.js"
import type { ExecutableRegistry } from "../../proc/registry.js"
import type { ExecCaller, ProcessTable } from "../../proc/table.js"
import { ProcessErrno, ProcessError, type CommandPrograms } from "../../proc/types.js"
import { attemptEach, throwFailures, type WorkerProcessBroker } from "../../proc/worker-broker.js"
import type { CommandScopes } from "./command-scopes.js"
import type { ForkPrecommitCache } from "./fork-precommit.js"
import type { SenderAdmission } from "./sender-admission.js"
import { requestSignalIfPresent } from "./signal-dispatch.js"
import type { SignalTransport } from "../../proc/signals.js"
import {
  workerProcessDirectoryId,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js"
import type { VfsIdentity as FilesystemIdentity } from "../../vfs/runtime-bridge.js"
import type {
  ProcessController,
  ProcessFilesystem,
  RuntimeLaunch,
  SupervisorModule,
} from "./contracts.js"
import { filesystemIdentity } from "./descriptor-transport.js"
import {
  nativeStopHandle,
  type NativeObservationOwner,
  type NativeStopHandle,
} from "./native-consumers.js"

export function processLifetimeKey(transport: WorkerProcessTransport): string {
  return `${workerProcessDirectoryId(transport)}:${transport.slot}:${transport.pid}`
}

export function findRuntimeProcessLifetime(
  roots: Iterable<WorkerProcessTransport>,
  pid: number,
): string | undefined {
  for (const root of roots) {
    const state = Array.from(directoryProcesses(root.directory)).find((entry) => entry.pid === pid)
    if (state) return `${workerProcessDirectoryId(root)}:${state.slot}:${pid}`
  }
  return undefined
}

export function getOrCreateLaunchState(
  states: WeakMap<object, RuntimeLaunch>,
  context: object,
): RuntimeLaunch {
  let launch = states.get(context)
  if (!launch) {
    launch = { active: false }
    states.set(context, launch)
  }
  return launch
}

export function createControllerRevocation(
  filesystem: ProcessFilesystem,
  controller: ProcessController,
): () => void {
  let revoked = false
  return () => {
    if (revoked) return
    revoked = true
    if (controller.filesystem) filesystem.revoke(controller.filesystem)
    controller.revoke?.()
  }
}

export function retireDisposedControllersMap(
  controllers: ReadonlyMap<number, ProcessController>,
  failed: ReadonlySet<ProcessController>,
  retainedRoots: ReadonlySet<number>,
  skip: (pid: number) => boolean,
  errors: unknown[],
): void {
  for (const [pid, controller] of controllers) {
    if (failed.has(controller) || retainedRoots.has(pid) || skip(pid)) continue
    try {
      controller.retired?.()
    } catch (error) {
      errors.push(error)
    }
  }
}

export function revokeRootProcess(
  entries: Iterable<readonly [number, WorkerProcessTransport]>,
  pid: number,
  directoryId: string | undefined,
  onMatch: (rootPid: number) => void,
): void {
  for (const [rootPid, transport] of entries) {
    if (directoryId !== undefined && workerProcessDirectoryId(transport) !== directoryId) continue
    for (const state of directoryProcesses(transport.directory)) {
      if (state.pid === pid) {
        onMatch(rootPid)
        return
      }
    }
  }
}

export function collectPendingFences(
  tablePids: Iterable<number>,
  controllerPids: Iterable<number>,
  statePids: Iterable<number>,
): Set<number> {
  return new Set(Array.from(tablePids).concat(Array.from(controllerPids), Array.from(statePids)))
}

async function stopObservationOwners(
  owners: Iterable<NativeObservationOwner>,
  errors: unknown[],
): Promise<void> {
  for (const owner of Array.from(owners)) {
    const failures = await owner.stopAll()
    for (const failure of failures) if (!errors.includes(failure)) errors.push(failure)
  }
}

async function settleNoWorkerFinalizers(
  tracked: Set<SpawnFinalizer>,
  errors: unknown[],
): Promise<void> {
  const finalizers = Array.from(tracked)
  tracked.clear()
  for (const result of await Promise.allSettled(finalizers.map((finalizer) => finalizer.done))) {
    if (result.status === "rejected" && !errors.includes(result.reason)) errors.push(result.reason)
  }
}

export function clearBrokerRootMaps(
  pid: number,
  controller: ProcessController | undefined,
  maps: {
    readonly controllers: Map<number, ProcessController>
    readonly capturedControllerStops: ReadonlyMap<number, () => void | Promise<void>>
    readonly retainedRootStops: Map<number, ProcessController>
    readonly capturedControllerRevocations: Map<number, () => void>
    readonly quiescedControllers: Set<number>
    readonly revokedControllers: Set<number>
    readonly fences: Map<number, Promise<void>>
  },
): void {
  if (controller && maps.capturedControllerStops.has(pid))
    maps.retainedRootStops.set(pid, controller)
  maps.controllers.delete(pid)
  maps.capturedControllerRevocations.delete(pid)
  maps.quiescedControllers.delete(pid)
  maps.revokedControllers.delete(pid)
  maps.fences.delete(pid)
}

export function deletePidFromMaps(
  pid: number,
  maps: readonly { delete(key: number): unknown }[],
): void {
  for (const map of maps) map.delete(pid)
}

export function stopManagedController(options: {
  readonly pid: number
  readonly controller: ProcessController
  readonly nativeStop: NativeStopHandle | undefined
  readonly capturedStop: (() => void | Promise<void>) | undefined
  readonly quiesce: () => void | Promise<void>
  readonly settleRoot: (group: MemberLease) => void
  readonly deleteStopping: () => void
  readonly retireChild: () => void
}): Promise<void> {
  const stop = options.nativeStop?.terminate ?? options.capturedStop
  const group = options.nativeStop?.membership()
  return Promise.resolve(options.quiesce())
    .then(() => stop?.())
    .then(() => {
      if (group) options.settleRoot(group)
      options.deleteStopping()
      options.retireChild()
    })
}

/**
 * A process's fence. Every part it begins is joined, even when a later part throws synchronously:
 * the throw is the fence's rejection, and an earlier part's own rejection is still observed. The
 * command exec joins last.
 */
export function buildProcessFence(options: {
  readonly revokeController: () => void
  readonly adapterQuiesce: () => StartedPart
  readonly controllerFilesystemFence: () => StartedPart
  readonly imageFilesystemFence: () => StartedPart
  readonly joinCommandExec: () => StartedPart
}): void | Promise<void> {
  const started = joinStarted((pending) => {
    options.revokeController()
    pending.push(options.adapterQuiesce())
    pending.push(options.controllerFilesystemFence())
    pending.push(options.imageFilesystemFence())
  })
  const join = options.joinCommandExec
  return started ? started.then(() => join()) : join()
}

export function takeControllerBindings(
  pid: number,
  maps: {
    readonly controllers: ReadonlyMap<number, ProcessController>
    readonly quiescedControllers: Set<number>
    readonly revokedControllers: Set<number>
    readonly capturedControllerRevocations: Map<number, () => void>
    readonly capturedControllerStops: ReadonlyMap<number, () => void | Promise<void>>
    readonly controllerNativeStops: ReadonlyMap<number, NativeStopHandle>
    readonly controllerNativeReturns: ReadonlyMap<
      number,
      import("./native-consumers.js").NativeReturnFollowers
    >
    readonly fences: ReadonlyMap<number, Promise<void>>
    readonly controllerStops: Map<number, { pending: Promise<void>; controllerStop: boolean }>
  },
) {
  const controller = maps.controllers.get(pid)
  const controllerQuiet = maps.quiescedControllers.has(pid)
  maps.quiescedControllers.delete(pid)
  maps.revokedControllers.delete(pid)
  const revokeController = maps.capturedControllerRevocations.get(pid)
  maps.capturedControllerRevocations.delete(pid)
  const bindings = {
    controller,
    controllerQuiet,
    revokeController,
    capturedControllerStop: maps.capturedControllerStops.get(pid),
    controllerNativeStop: maps.controllerNativeStops.get(pid),
    controllerNativeReturn: maps.controllerNativeReturns.get(pid),
    fence: maps.fences.get(pid),
    controllerStopping: maps.controllerStops.get(pid),
  }
  maps.controllerStops.delete(pid)
  return bindings
}

export function collectDisposalStopTasks(options: {
  readonly imageStops: readonly Promise<void>[]
  readonly controllers: ReadonlyMap<number, ProcessController>
  readonly retainedRootStops: ReadonlyMap<number, ProcessController>
  readonly controllerStops: ReadonlyMap<number, { readonly pending: Promise<void> }>
  readonly pendingLaunches: ReadonlyMap<number, { readonly settled: Promise<void> }>
  readonly imageLaunches: readonly { readonly pending?: { readonly settled: Promise<void> } }[]
  readonly physicalHandles: Promise<void> | undefined
  readonly stopController: (pid: number, controller: ProcessController) => Promise<void>
}): Promise<void>[] {
  const stops = options.imageStops.concat(
    Array.from(options.controllers, ([pid, controller]) => options.stopController(pid, controller)),
    Array.from(options.retainedRootStops, ([pid, controller]) =>
      options.stopController(pid, controller),
    ),
    Array.from(options.controllerStops.values(), (stopping) => stopping.pending),
    Array.from(options.pendingLaunches.values(), (launch) => launch.settled).concat(
      options.imageLaunches.map((launch) => launch.pending?.settled ?? Promise.resolve()),
    ),
  )
  if (options.physicalHandles) stops.push(options.physicalHandles)
  return stops
}

/**
 * Begins every pending fence on suspension. `report` receives each fence that fails with its
 * failure, so the caller can leave a fence another owner reports to that owner.
 */
function runSuspendFences(
  pids: Iterable<number>,
  quiesce: (pid: number) => void | Promise<void>,
  fences: Map<number, Promise<void>>,
  report: (fence: Promise<void>, error: unknown) => void,
): void {
  for (const pid of pids) {
    try {
      const pending = quiesce(pid)
      if (pending) void pending.catch((error) => report(pending, error))
    } catch (error) {
      fences.set(pid, Promise.reject(error))
    }
  }
}

export function revokeAllControllers(
  pids: Iterable<number>,
  revoke: (pid: number) => void,
  report: (error: unknown) => void,
): void {
  for (const pid of pids) {
    try {
      revoke(pid)
    } catch (error) {
      report(error)
    }
  }
}

export function wrapExternalLaunchHandle(options: {
  readonly pid: number
  readonly ownedHandle: NativeStopHandle
  readonly controllerStop: () => NativeStopHandle | undefined
  readonly onComplete: () => void
  readonly onSettled: () => void
  readonly trackStopping: (stopping: Promise<void>) => void
  readonly deleteStopping: () => void
}): import("../../proc/types.js").ProcessHandle {
  return {
    terminate: () => {
      let pending: void | Promise<void>
      let stopped: void | Promise<void> = undefined
      try {
        stopped = options.ownedHandle.terminate()
        const stopController = options.controllerStop()
        const stopCapturedController = () => stopController?.terminate()
        pending = stopped ? stopped.then(stopCapturedController) : stopCapturedController()
      } catch (error) {
        // The synchronous failure is the termination's failure; an owned stop already under way
        // still settles, and its own rejection is observed rather than left unhandled.
        if (stopped) void stopped.catch(() => {})
        options.onSettled()
        throw error
      }
      if (pending) {
        const stopping = pending
          .then(() => {
            options.deleteStopping()
            options.onComplete()
          })
          .finally(options.onSettled)
        options.trackStopping(stopping)
        return stopping
      }
      options.onComplete()
      options.onSettled()
    },
  }
}

export function retireBrokerChildController(
  pid: number,
  child: { readonly controller?: ProcessController } | undefined,
  maps: {
    readonly controllers: Map<number, ProcessController>
    readonly capturedControllerRevocations: Map<number, () => void>
    readonly quiescedControllers: Set<number>
    readonly revokedControllers: Set<number>
    readonly fences: Map<number, Promise<void>>
  },
  releaseAcquired: () => void,
  report: (error: unknown) => void,
): void {
  const controller = child?.controller ?? maps.controllers.get(pid)
  if (!child) {
    maps.controllers.delete(pid)
    maps.capturedControllerRevocations.delete(pid)
    maps.fences.delete(pid)
  }
  maps.quiescedControllers.delete(pid)
  maps.revokedControllers.delete(pid)
  releaseAcquired()
  try {
    controller?.retired?.()
  } catch (error) {
    report(error)
  }
}

export function captureBrokerConsumerStop(
  owner: NativeObservationOwner | undefined,
  stop: () => void | Promise<void>,
  onReturned?: () => void,
): NativeStopHandle {
  if (!owner) throw new ProcessError(ProcessErrno.SRCH, "Root is not admitted")
  const returned = owner.acquire()
  const handle = nativeStopHandle(
    { terminate: stop },
    () => {
      owner.removeStop(handle)
      onReturned?.()
      returned()
    },
    () => owner.close(),
    (error) => owner.fail(error),
  )
  owner.addStop(handle)
  return handle
}

export function clearDisposedBrokerState(
  maps: readonly { clear(): void }[],
  cleanup: {
    readonly disposeForkPrecommit: () => void
    readonly closeWatches: () => void
    readonly observationOwners: Iterable<NativeObservationOwner>
    readonly stopTracking: () => void
  },
): void {
  clearDisposedMaps(maps)
  cleanup.disposeForkPrecommit()
  cleanup.closeWatches()
  closeDisposedObservationOwners(cleanup.observationOwners)
  cleanup.stopTracking()
}

export async function finalizeStoppedBrokerProcess(
  pid: number,
  stopped: Promise<void> | undefined,
  hooks: {
    readonly nativeLaunchReturns: Map<number, () => void>
    readonly observationOwners: ReadonlyMap<number, NativeObservationOwner>
    readonly collect: () => void
    readonly revoke: () => void
    readonly forgetStop: () => void
    readonly releaseAcquired: () => void
  },
): Promise<void> {
  if (!stopped) return
  await stopped
  const returned = hooks.nativeLaunchReturns.get(pid)
  hooks.nativeLaunchReturns.delete(pid)
  returned?.()
  hooks.observationOwners.get(pid)?.close()
  hooks.collect()
  hooks.revoke()
  hooks.forgetStop()
  hooks.releaseAcquired()
}

export async function completeBrokerRootExit(
  pid: number,
  code: number,
  hooks: {
    readonly revoke: () => void
    readonly activation: Promise<import("../../proc/supervisor.js").ProcessSupervisor> | undefined
    readonly supervisor: () => import("../../proc/supervisor.js").ProcessSupervisor | undefined
    readonly reserved: () =>
      | { readonly outcome: import("../../proc/outcome.js").OutcomeWord }
      | undefined
    readonly claim: (outcome: import("../../proc/outcome.js").OutcomeWord, code: number) => void
    readonly quiesce: () => void | Promise<void>
    readonly confirm: () => void
    readonly complete: () => void
    readonly closeObservation: () => void
    readonly retireRoots: () => void
    readonly report: (error: unknown) => void
  },
): Promise<void> {
  hooks.revoke()
  if (!hooks.activation) {
    const root = hooks.reserved()
    if (root) hooks.claim(root.outcome, code)
    await hooks.quiesce()
    hooks.confirm()
    if (root) hooks.complete()
    hooks.closeObservation()
    hooks.retireRoots()
    return
  }
  let supervisor: import("../../proc/supervisor.js").ProcessSupervisor | undefined
  try {
    supervisor = await hooks.activation
  } catch (error) {
    hooks.report(error)
    supervisor = hooks.supervisor()
  }
  if (supervisor?.get(pid)) {
    supervisor.exit(pid, code)
    await supervisor.waitForExit(0, pid)
  } else await hooks.quiesce()
  hooks.confirm()
  if (hooks.reserved()) hooks.complete()
  hooks.closeObservation()
  hooks.retireRoots()
}

function clearDisposedMaps(maps: readonly { clear(): void }[]): void {
  for (const map of maps) map.clear()
}

function closeDisposedObservationOwners(owners: Iterable<NativeObservationOwner>): void {
  for (const owner of owners) {
    if (owner.deferred) owner.abandon()
    else owner.close()
  }
}

async function collectSettledStopErrors(
  stops: readonly Promise<void>[],
  errors: unknown[],
): Promise<void> {
  for (const result of await Promise.allSettled(stops)) {
    if (result.status === "rejected") errors.push(result.reason)
  }
}

async function finalizeDisposedStops(
  pids: Iterable<number>,
  finalize: (pid: number) => Promise<void>,
  errors: unknown[],
): Promise<void> {
  for (const pid of Array.from(pids)) {
    try {
      await finalize(pid)
    } catch (error) {
      if (!errors.includes(error)) errors.push(error)
    }
  }
}

export async function quiesceUnstartedTransport(
  transport: WorkerProcessTransport,
  acquired: boolean,
  filesystemOwner: ProcessFilesystem,
  quiesceProcess: (pid: number) => void | Promise<void>,
  collectProcess: (pid: number, directoryId: string) => void,
): Promise<void> {
  let filesystem: FilesystemIdentity | undefined
  try {
    filesystem = filesystemIdentity(transport)
  } catch (error) {
    // Invalid metadata proves nothing about an acquired consumer, but foreign PID
    // aliases never inherit a local lifetime's physical cleanup obligations.
    if (acquired) throw error
  }
  const pending: Promise<void>[] = []
  if (filesystem) {
    filesystemOwner.revoke(filesystem)
    pending.push(filesystemOwner.quiesce(filesystem))
  }
  if (acquired) pending.push(Promise.resolve(quiesceProcess(transport.pid)))
  await Promise.all(pending)
  collectProcess(transport.pid, workerProcessDirectoryId(transport))
}

export function stopDisposalControllerRecord(options: {
  readonly controller: ProcessController
  readonly failed: Set<ProcessController>
  readonly stopping?: { readonly pending: Promise<void>; readonly controllerStop: boolean }
  readonly nativeStop?: NativeStopHandle
  readonly capturedStop?: () => void | Promise<void>
  readonly ownsConsumer: boolean
  readonly settleRoot: (group: MemberLease) => void
  readonly rootStopped: () => void
  readonly allocationFailed: (error: unknown) => void
}): Promise<void> {
  const { controller, failed, stopping, nativeStop, capturedStop, ownsConsumer } = options
  const pending = stopping?.controllerStop
    ? stopping.pending
    : Promise.resolve().then(() => capturedStop?.())
  const group = ownsConsumer ? nativeStop?.membership() : undefined
  return pending
    .then(() => {
      if (group) options.settleRoot(group)
      if (ownsConsumer) options.rootStopped()
    })
    .catch((error) => {
      group?.failed()
      if (ownsConsumer) options.allocationFailed(error)
      failed.add(controller)
      throw error
    })
}

export interface BrokerDisposalContext {
  readonly suspend: () => void
  readonly activation?: Promise<unknown>
  readonly disposeSupervisor: () => void
  readonly fenceAndSweep: () => Promise<void>
  readonly fenceReceipts: () => Promise<void>
  readonly quiesce: () => Promise<void>
  readonly pendingLaunches: ReadonlyMap<number, { readonly acquired: Promise<unknown> }>
  readonly imageLaunches: () => readonly {
    readonly pending?: { readonly acquired: Promise<unknown> }
  }[]
  readonly retireFencedProcesses: () => Promise<void> | undefined
  readonly collectStops: (
    physicalHandles: Promise<void> | undefined,
    failed: Set<ProcessController>,
  ) => Promise<void>[]
  readonly disposePipes: () => void
  readonly joinSharedGuests: () => Promise<void>
  readonly imageStops: () => Iterable<number>
  readonly finalizeProcess: (pid: number) => Promise<void>
  readonly observationOwners: () => Iterable<NativeObservationOwner>
  readonly retireDisposedControllers: (
    failed: ReadonlySet<ProcessController>,
    errors: unknown[],
  ) => void
  readonly unsettledGroupMembers: () => number
  readonly retirementGate: {
    readonly resolve: () => void
    readonly reject: (reason?: unknown) => void
  }
  readonly noWorkerFinalizers: Set<SpawnFinalizer>
  readonly retryGroupSeals: () => void
  readonly clearState: () => void
  readonly report: (error: unknown) => void
}

export interface BrokerSuspendContext {
  readonly stopHelpers: () => void
  readonly states: () => readonly { readonly pid: number; readonly signals: SignalTransport }[]
  readonly rootReservations: () => Iterable<SignalTransport>
  readonly tableRecords: () => Iterable<SignalTransport & { readonly pid: number }>
  readonly controllerPids: () => Iterable<number>
  readonly revokeRuntimeProcess: (pid: number) => void
  readonly revokeTransport: (pid: number) => void
  readonly revokeControllers: () => void
  readonly quiesceProcess: (pid: number) => void | Promise<void>
  readonly fences: Map<number, Promise<void>>
  readonly reportSuspendedFence: (fence: Promise<void>, error: unknown) => void
  readonly disposeTransport: () => void
  readonly disposeSupervisor: () => void
}

export interface BrokerRuntimeMessageContext {
  readonly admission: SenderAdmission
  readonly forkPrecommit: ForkPrecommitCache
  readonly transport: WorkerProcessBroker
  readonly registry: ExecutableRegistry
  readonly table: ProcessTable
  readonly commands: CommandScopes
  readonly assertCoherent?: () => void
  readonly suspended: () => boolean
  readonly sourceImage: (pid: number) => number | undefined
  readonly executableName: (pid: number, name: string) => string
  readonly retireAndWatch: () => void
}

export async function dispatchBrokerRuntimeMessage(
  ctx: BrokerRuntimeMessageContext,
  message: WorkerProcessMessage,
  senderPid: number,
  caller?: ExecCaller,
): Promise<void> {
  const sender = ctx.admission.authorize(message, senderPid, caller)
  if (!sender) return
  if (message.operation === ProcOperation.EXEC_ACCESS) {
    await ctx.admission.accessMessage(message, senderPid, sender.transport, sender.result)
    return
  }
  if (message.operation === ProcOperation.EXEC_ACCESS_CANCEL) {
    ctx.admission.cancelAccessMessage(message, senderPid, sender.transport)
    return
  }
  if (message.operation === ProcOperation.FORK_EXEC_RESOLVE) {
    await ctx.forkPrecommit.dispatchMessage(message, senderPid, sender.transport, sender.result, {
      sourceImage: ctx.sourceImage(senderPid),
      registry: ctx.registry,
      executableName: ctx.executableName,
      commandPrograms: (rootPid): CommandPrograms | undefined =>
        ctx.table.get(senderPid)?.commandPrograms ?? ctx.commands.programsFor(rootPid),
      assertCoherent: ctx.assertCoherent,
      suspended: ctx.suspended,
    })
    return
  }
  await ctx.transport.handle(message, senderPid, sender.caller)
  ctx.retireAndWatch()
}

export interface BrokerRootRetirementContext {
  readonly retirable: () => Iterable<{
    readonly pid: number
    readonly root?: { readonly job: number }
  }>
  readonly retireRoot: (pid: number, rootJob: number | undefined) => void
  readonly report: (error: unknown) => void
}

export function retireBrokerRoots(ctx: BrokerRootRetirementContext): void {
  for (const { pid, root } of ctx.retirable()) {
    try {
      ctx.retireRoot(pid, root?.job)
    } catch (error) {
      ctx.report(error)
    }
  }
}

export function suspendBrokerProcesses(ctx: BrokerSuspendContext): void {
  ctx.stopHelpers()
  const states = ctx.states()
  const records = Array.from(ctx.tableRecords())
  // Publish every outcome before running user revocation callbacks.
  for (const state of states) requestSignalIfPresent(state.signals, 9)
  for (const root of ctx.rootReservations()) requestSignalIfPresent(root, 9)
  for (const record of records) requestSignalIfPresent(record, 9)
  for (const state of states) {
    ctx.revokeRuntimeProcess(state.pid)
    ctx.revokeTransport(state.pid)
  }
  ctx.revokeControllers()
  // Retain every fence before transport disposal drops reservations and supervisor disposal
  // removes table records. Neither logical death nor terminate() proves admission quiescence.
  const pids = collectPendingFences(
    records.map((record) => record.pid),
    ctx.controllerPids(),
    states.map((state) => state.pid),
  )
  runSuspendFences(pids, ctx.quiesceProcess, ctx.fences, ctx.reportSuspendedFence)
  // Both run whatever the other throws; disposal reports every failure after its full teardown.
  const steps = [ctx.disposeTransport, ctx.disposeSupervisor]
  throwFailures(attemptEach(steps), "Process broker suspension failed")
}

export async function disposeBrokerProcesses(ctx: BrokerDisposalContext): Promise<void> {
  const errors = attemptEach([() => ctx.suspend()])
  if (ctx.activation) {
    try {
      await ctx.activation
    } catch (error) {
      ctx.report(error)
    }
    ctx.disposeSupervisor()
  }
  await ctx.fenceAndSweep()
  try {
    await ctx.fenceReceipts()
  } catch (error) {
    errors.push(error)
  }
  await ctx.quiesce()
  // A controller stop may release a physical handle, but cannot consume authority
  // before a pending launcher acquires it. Then settle both stops before retirement.
  await Promise.all(
    Array.from(ctx.pendingLaunches.values(), (launch) => launch.acquired).concat(
      ctx.imageLaunches().map((launch) => launch.pending?.acquired ?? Promise.resolve()),
    ),
  )
  const physicalHandles = ctx.retireFencedProcesses()
  // Suspension freezes every owned pipe cursor; the filesystem fence above is still
  // mandatory. Attempt and settle every physical stop even if another consumer fails.
  const failedControllers = new Set<ProcessController>()
  const stops = ctx.collectStops(physicalHandles, failedControllers)
  await collectSettledStopErrors(stops, errors)
  try {
    ctx.disposePipes()
  } catch (error) {
    errors.push(error)
  }
  await finalizeDisposedStops(ctx.imageStops(), ctx.finalizeProcess, errors)
  await ctx.joinSharedGuests()
  await stopObservationOwners(ctx.observationOwners(), errors)
  ctx.retireDisposedControllers(failedControllers, errors)
  const unsettled = ctx.unsettledGroupMembers()
  if (unsettled)
    errors.push(new Error(`${unsettled} memory group members have no proven physical stop`))
  if (errors.length) {
    const failure = new AggregateError(errors, "Process broker cleanup failed")
    ctx.retirementGate.reject(failure)
    throw failure
  }
  ctx.retirementGate.resolve()
  await settleNoWorkerFinalizers(ctx.noWorkerFinalizers, errors)
  ctx.retryGroupSeals()
  if (errors.length) throw new AggregateError(errors, "Process broker cleanup failed")
  ctx.clearState()
}

export function reportRestoreCleanupFailure(
  event: Extract<RestorePageMessage, { readonly kind: typeof RestoreStep.CLEANUP_FAILED }>,
  hooks: ContinuationHooks | undefined,
  report: (error: unknown) => void,
): void {
  const hook = hooks?.diagnostic
  const error = new Error(
    `${event.message} (root ${event.attempt.root}, image ${event.attempt.sourceImage}, generation ${event.attempt.generation}, request ${event.attempt.id}, parent ${event.attempt.parentPid}, child ${event.attempt.pid}, context ${event.attempt.contextKey})\nInitiating failure ${event.primary}\nCleanup ${event.cleanup}`,
  )
  if (!hook) {
    report(error)
    return
  }
  Object.freeze(event.attempt)
  reportBrokerError(() => hook(Object.freeze(event)), error)
}

export function loadRestoreLauncher(options: {
  readonly images: ProcessImages
  readonly receipts: SpawnReceipts
  readonly companions: CompanionModuleCache
  readonly workers: ReadyWorkerPool
  readonly hooks: () => ContinuationHooks | undefined
  readonly disposed: () => boolean
  readonly allocationCreated?: (
    allocationId: string,
    physicalWorker: object,
    rootPid: number,
  ) => void
  readonly send: Parameters<
    ConstructorParameters<typeof RestoreLauncher>[0]["send"]
  >[0] extends infer E
    ? (event: E) => void
    : never
  readonly report: (error: unknown) => void
  readonly importLauncher?: () => Promise<typeof import("./continuation/launch.js")>
}): Promise<RestoreLauncher> {
  return (options.importLauncher?.() ?? import("./continuation/launch.js")).then(
    ({ RestoreLauncher }) =>
      new RestoreLauncher({
        images: options.images,
        receipts: options.receipts,
        companions: options.companions,
        hooks: options.hooks,
        disposed: options.disposed,
        canTakeMainSpare: (launchOptions) =>
          isMainSpareEligible(
            launchOptions,
            undefined,
            undefined,
            options.workers.speculatesMain,
          ) &&
          options.workers.hasMainSpare() &&
          !options.workers.hasPendingMainSpareStop(),
        hasReclaimableMainSpare: () => options.workers.hasReclaimableMainSpare(),
        evictAndSettleMainSpare: () => options.workers.evictAndSettleMainSpare(),
        allocationCreated: options.allocationCreated,
        send: options.send,
        report: options.report,
      }),
  )
}

async function cleanupFailedRootAdoption(options: {
  readonly adopted: boolean
  readonly boot: boolean
  readonly suspended: boolean
  readonly faulted: boolean
  readonly deleteCommand: () => void
  readonly dropArea: () => void
  readonly retire: () => Promise<void>
}): Promise<void> {
  if (!options.adopted) {
    options.deleteCommand()
    return
  }
  if (options.boot) options.dropArea()
  if (options.suspended || options.faulted) return
  await options.retire().catch(() => {})
}

interface ActivateBrokerSupervisorOptions {
  readonly activate?: (() => Promise<SupervisorModule>) | undefined
  /** The supervisor's code did not load: the next activation loads it again. */
  readonly unavailable: () => void
  readonly createSupervisor: (
    proc: SupervisorModule,
    config: ConstructorParameters<typeof ProcessSupervisor>[0],
  ) => ProcessSupervisor
  readonly attachRoots: boolean
  readonly suspended: () => boolean
  readonly registry: ExecutableRegistry
  readonly table: ProcessTable
  readonly filesystem: ProcessFilesystem
  readonly commands: CommandScopes
  readonly launches: AdapterLaunches
  readonly images: ProcessImages
  readonly controllers: ProcessControllers
  readonly workers: ReadyWorkerPool
  readonly owners: OwnerRoots
  readonly signals: SignalDispatch
  readonly diagnostics: StartupDiagnostics
  readonly admission: SenderAdmission
  readonly rootDirectories: RootDirectories
  readonly transport: WorkerProcessBroker
  readonly membership: GroupMembership
  readonly fences: Map<number, Promise<void>>
  readonly observationOwners: ReadonlyMap<number, NativeObservationOwner>
  readonly onSupervisor: (supervisor: ProcessSupervisor) => void
  readonly retirementFence: (pid: number) => void | Promise<void>
  readonly retireProcess: (pid: number) => Promise<void>
  readonly publishImage: (
    pid: number,
    generation: number,
    argv: readonly string[],
    exePath: string | undefined,
  ) => void
  readonly revokeRuntimeProcess: (pid: number) => void
  readonly releaseAcquiredProcess: (pid: number) => void
  readonly retireRoots: () => void
  readonly report: (error: unknown) => void
}

async function stopExitedChild(
  options: Pick<ActivateBrokerSupervisorOptions, "images" | "launches" | "controllers">,
  pid: number,
): Promise<void> {
  const stopping = options.images.stopFor(pid)
  if (stopping) {
    await stopping
    return
  }
  await options.launches.pendingLaunches.get(pid)?.settled
  if (!options.launches.isActive(pid)) await options.controllers.stop(pid)
}

async function finishChildExit(
  options: Pick<
    ActivateBrokerSupervisorOptions,
    "images" | "launches" | "controllers" | "observationOwners" | "retireRoots"
  >,
  pid: number,
): Promise<void> {
  await stopExitedChild(options, pid)
  options.observationOwners.get(pid)?.close()
  options.retireRoots()
}

function buildBrokerSupervisor(
  proc: SupervisorModule,
  options: ActivateBrokerSupervisorOptions,
): ProcessSupervisor {
  const supervisor = options.createSupervisor(proc, {
    registry: options.registry,
    commandGraphics: (root, id) => graphicsPolicy(options.commands, root, id),
    commandPrograms: (rootPid) => options.commands.programsFor(rootPid),
    table: options.table,
    launch: (context) => options.launches.launch(context),
    launchCommand: (context) => options.launches.launch(context),
    canConfirmExit: (pid) =>
      options.suspended() ||
      (options.images.canConfirmExit(pid) ??
        options.controllers.get(pid)?.canConfirmExit?.() ??
        true),
    quiesce: (pid) => options.retirementFence(pid),
    retire: (pid) => options.retireProcess(pid),
    stopImage: (...args) => options.images.stopReplacing(...args),
    reserveReplacement: (...args) => options.images.execs.reserve(...args),
    replacementRoom: (error) => idleRoom(error, options.workers),
    commitReplacement: (...args) => options.images.commitReplacement(...args),
    commitExec: (...args) => options.owners.commitExec(...args),
    imageResolved: (pid, generation, argv, exePath) =>
      options.publishImage(pid, generation, argv, exePath),
    deliverSignal: (pid, signal) => options.signals.deliverManaged(pid, signal),
    deliverJobSignal: (jobId, signal) => options.signals.deliverManagedJob(jobId, signal),
    replacementFailed: (pid, error) => options.diagnostics.replacementFailed(pid, error),
    staleImage: (pid) => {
      const record = options.table.get(pid)
      if (record) options.admission.traceProcess(record, "dropped", "stale-image")
    },
    startFailed: (pid, error, active) => options.diagnostics.startFailed(pid, error, active),
    onError: (error) => options.report(error),
    assertProgramsCoherent: options.rootDirectories.assertCoherent,
  })
  options.onSupervisor(supervisor)
  supervisor.onChildExit((event) => {
    options.revokeRuntimeProcess(event.pid)
    const transport = options.transport.get(event.pid)
    if (transport && !options.images.acknowledged(event.pid))
      options.filesystem.revoke(filesystemIdentity(transport))
    void finishChildExit(options, event.pid).catch((error) => options.report(error))
  })
  supervisor.onProcessQuiescent((event) => {
    options.fences.delete(event.pid)
    options.releaseAcquiredProcess(event.pid)
    options.membership.settleStopping()
  })
  supervisor.onJobReap(() => options.retireRoots())
  if (options.attachRoots) options.rootDirectories.activateExisting(supervisor)
  if (options.suspended()) supervisor.dispose()
  return supervisor
}

export function activateBrokerSupervisor(
  options: ActivateBrokerSupervisorOptions,
): Promise<ProcessSupervisor> {
  return (options.activate?.() ?? import("../../proc/supervisor.js")).then(
    (proc) => buildBrokerSupervisor(proc, options),
    (error: unknown) => {
      options.unavailable()
      throw error
    },
  )
}

export function quiesceBrokerProcess(
  pid: number,
  options: {
    readonly hasImage: boolean
    readonly imageQuiesceFinal: () => void | Promise<void>
    readonly rootTransport: WorkerProcessTransport | undefined
    readonly fences: Map<number, Promise<void>>
    readonly hasController: boolean
    readonly controllerQuiesced: boolean
    readonly markControllerQuiesced: () => void
    readonly collect: () => void
    readonly buildFence: () => void | Promise<void>
  },
): void | Promise<void> {
  if (options.hasImage) {
    if (!options.rootTransport || directoryReaperPid(options.rootTransport.directory) !== 0) {
      return options.imageQuiesceFinal()
    }
  }
  const pending = options.fences.get(pid)
  if (pending) return pending
  // The supervisor drops settled fence promises before physical stop is scheduled.
  // Retain completion only while this process still owns its controller.
  if (options.hasController && options.controllerQuiesced) return
  const complete = () => {
    options.collect()
    if (options.hasController) options.markControllerQuiesced()
  }
  let fence: void | Promise<void>
  try {
    fence = options.buildFence()
  } catch (error) {
    fence = Promise.reject(error)
  }
  if (fence) {
    const next = Promise.resolve(fence).then(complete)
    options.fences.set(pid, next)
    return next
  }
  // Completion can throw (a pipe cell at its hold limit); that is this process's fence failing,
  // so quiescing never throws and a caller's loop reaches every process.
  try {
    complete()
  } catch (error) {
    const failed = Promise.reject(error)
    options.fences.set(pid, failed)
    return failed
  }
}

export async function retireBrokerProcess(
  rejectedTransferFenced: boolean,
  options: {
    readonly pendingAcquired: Promise<void> | undefined
    observationOwner(): Pick<NativeObservationOwner, "close" | "join"> | undefined
    suspended(): boolean
    readonly retirementGate: Promise<void>
    readonly stopImage: () => Promise<void> | undefined
    readonly stopController: () => Promise<void> | undefined
    readonly finalizeProcess: () => Promise<void>
  },
): Promise<void> {
  await options.pendingAcquired
  options.observationOwner()?.close()
  // A rejected transfer never entered a guest adapter. Its own fence is already
  // complete, and shutdown waits for that rejection before it opens the global stop gate.
  if (options.suspended() && !rejectedTransferFenced) {
    await options.retirementGate
    return
  }
  const owner = options.observationOwner()
  const stopping = options.stopImage()
  if (stopping) await stopping
  else {
    await options.stopController()
    await options.finalizeProcess()
  }
  await owner?.join()
}

export async function adoptManagedRoot(options: {
  readonly available: boolean
  readonly assertCoherent?: () => void
  readonly ensureStarted: () => void
  readonly fillColdMainSpare: () => void
  readonly registerCommand: () => void
  readonly adopt: () => Promise<void>
  readonly isAdopted: () => boolean
  readonly boot: boolean
  readonly isSuspended: () => boolean
  readonly isFaulted: () => boolean
  readonly deleteCommand: () => void
  readonly dropArea: () => void
  readonly retire: () => Promise<void>
}): Promise<void> {
  if (!options.available) throw new Error("Process broker is unavailable")
  options.assertCoherent?.()
  options.ensureStarted()
  options.fillColdMainSpare()
  options.registerCommand()
  try {
    await options.adopt()
  } catch (error) {
    await cleanupFailedRootAdoption({
      adopted: options.isAdopted(),
      boot: options.boot,
      suspended: options.isSuspended(),
      faulted: options.isFaulted(),
      deleteCommand: options.deleteCommand,
      dropArea: options.dropArea,
      retire: options.retire,
    })
    throw error
  }
}

import {
  reclaimSettledDirectoryDiagnostic,
  settlePendingDirectoryDiagnostic,
} from "../../../proc/directory.js"
import {
  workerProcessDirectoryId,
  type WorkerProcessTransport,
} from "../../../proc/worker-client.js"
import type { ProcessFilesystem } from "../contracts.js"
import { filesystemIdentity } from "../descriptor-transport.js"
import { settleMainWorkerCharges } from "../exec/in-place.js"
import type { ImageHost, RuntimeChild } from "../image-records.js"
import type { MappedDirectories } from "../mapped-directories.js"
import { settleStop } from "../native-consumers.js"
import type { PipeReturns } from "../pipes/returns.js"
import type { HeldLifetimes } from "../retirement/held-lifetimes.js"
import type { TerminalOutputs } from "../terminal-outputs.js"
import { combineDrains } from "../workers/stop-drain.js"
import type { UnprovenWorkers } from "../workers/worker-observation.js"
import { DetachWitness } from "./attachments.js"
import type { PageThreads } from "./component.js"
import type { MainImage } from "./main-launch.js"
import {
  hasThreadStops,
  MAIN_THREAD,
  mainAttachmentDrain,
  revokeMainAttachments,
} from "./main-revocation.js"
import { abandonSharedGuest, retireSharedGuest, type SharedMemoryHost } from "./shared-memory.js"

export interface MainStopHost {
  readonly filesystem: ProcessFilesystem
  readonly pipeReturns: PipeReturns
  readonly directories: MappedDirectories
  readonly lifetimes: HeldLifetimes
  readonly terminalOutputs: TerminalOutputs
  readonly sharedGuests: SharedMemoryHost
  readonly unproven: UnprovenWorkers
  readonly threads: PageThreads
  readonly host: ImageHost
  readonly children: Map<number, RuntimeChild>
  onUnmapped?(child: MainImage, proven: boolean): void
  imageFence(child: RuntimeChild): Promise<void>
  disposeNetwork(child: RuntimeChild): void
  stopNotifications(child: RuntimeChild, errors: unknown[]): Promise<boolean>
}

/** Terminates a main image's Worker with its current plus accumulated prior-generation drains. */
function terminateMainImage(host: ImageHost, child: RuntimeChild): Promise<void> {
  const currentDrain = mainAttachmentDrain(host, child)
  const late = child.workerRecord?.late
  const drain = late?.length ? combineDrains(late, currentDrain) : currentDrain
  if (child.workerRecord) child.workerRecord.late = []
  return (child.mainStop ??= child.workerImage!.terminate(
    Boolean(child.replacing),
    child.group,
    () => host.signalStop(child.context.pid),
    drain,
  ))
}

/** A secondary called exec. Stop main without dropping the process or the caller's lane. */
export async function stopFormerMainImage(
  deps: Pick<MainStopHost, "filesystem" | "host">,
  child: RuntimeChild,
): Promise<void> {
  child.companionResponder?.close()
  await revokeMainAttachments(child)
  await terminateMainImage(deps.host, child)
  if (!(await child.workerImage!.exitProof())) throw new Error("exec main Worker exit is unproven")
  const unmapped = await deps.filesystem.endLane!(child.filesystem)
  unmapped()
  child.attachments!.detach(MAIN_THREAD, DetachWitness.STOPPED)
}

/** The stop witness of the image's Worker: its attachments detach and the epoch closes. */
export function detachMainAttachments(child: MainImage, witness: DetachWitness): void {
  child.attachments?.detach(MAIN_THREAD, witness)
  child.attachments?.retire()
}

/** The image's stop failed: what its Worker could reach stays held. */
export function stopMainUnproven(
  deps: Pick<MainStopHost, "lifetimes" | "pipeReturns">,
  child: MainImage,
): void {
  child.companionResponder?.close()
  child.continuationPin?.release()
  deps.lifetimes.workerStopped(child.transport.lifetime, false)
  deps.pipeReturns.imageUnproven(child.identity.rootPid, child.directoryToken)
  deps.pipeReturns.workerExited(child.physicalWorker, false)
  const settleOutput = child.settleOutput
  child.settleOutput = undefined
  settleOutput?.(false)
  const imageControls = child.imageControls
  child.imageControls = undefined
  imageControls?.settle(false)
  const notificationHold = child.notificationHold
  child.notificationHold = undefined
  notificationHold?.settleGuest(false)
  const workerRecord = child.workerRecord
  child.workerRecord = undefined
  settleMainWorkerCharges(workerRecord, false)
  detachMainAttachments(child, DetachWitness.UNPROVEN)
}

/** Settles all Worker-mapped resources once physical exit proof arrives. */
export function settleMainUnmapping(
  deps: Pick<
    MainStopHost,
    "pipeReturns" | "directories" | "lifetimes" | "sharedGuests" | "host" | "onUnmapped"
  >,
  child: MainImage,
  replacing = false,
): Promise<void> | undefined {
  const directory = child.identity.directory
  const token = child.directoryToken
  const physicalWorker = child.physicalWorker
  const ownerImage = child.ownerImage
  const detached = child.workerImage?.detachExitObserver()
  const settleOutput = child.settleOutput
  child.settleOutput = undefined
  const imageControls = child.imageControls
  child.imageControls = undefined
  const notificationHold = child.notificationHold
  child.notificationHold = undefined
  const workerRecord = child.workerRecord
  child.workerRecord = undefined
  const { rootPid } = child.identity
  detached?.observer.whenExited((proven) => {
    if (proven) deps.pipeReturns.imageStopped(rootPid, token)
    else deps.pipeReturns.imageUnproven(rootPid, token)
  })
  // A shared alias settles its ticket through its own stop, on the same exit proof.
  const shared = child.sharedGuest
  const settleTicket = shared ? undefined : detached?.settleTicket
  if (shared && detached && !shared.retiring)
    retireSharedGuest(deps.sharedGuests, child, shared, detached.observer)
  const settle = (proven: boolean) => {
    settleTicket?.(proven)
    deps.directories.stopped(directory, token, proven)
    deps.lifetimes.workerStopped(child.transport.lifetime, proven)
    deps.pipeReturns.workerExited(physicalWorker, proven)
    settleOutput?.(proven)
    imageControls?.settle(proven)
    notificationHold?.settleGuest(proven)
    settleMainWorkerCharges(workerRecord, proven)
    if (proven && !replacing) reclaimSettledDirectoryDiagnostic(child.transport)
    detachMainAttachments(child, proven ? DetachWitness.STOPPED : DetachWitness.UNPROVEN)
    if (!child.sleepDetach) deps.onUnmapped?.(child, proven)
  }
  if (child.group || !detached) {
    // A group member's stop is no exit proof for SAB unmapping: its Worker may still map lanes.
    // When the platform still provides a trusted Worker close observer (e.g. Bun without WebLocks),
    // forward positive execution stop and reclaim settled diagnostics once exit is confirmed.
    if (child.group && detached) {
      detached.observer.whenExited((proven) => {
        if (!proven) return
        if (ownerImage !== undefined) deps.host.notifyExecutionStopped(ownerImage)
        if (!replacing) reclaimSettledDirectoryDiagnostic(child.transport)
      })
    }
    settle(!child.group)
    return
  }
  let settled = false
  const wait = new Promise<void>((resolve) => {
    detached.observer.whenExited((proven) => {
      settled = true
      settle(proven)
      resolve()
    })
  })
  if (settled) return
  // Both branches can leave the image table before their trusted close events arrive.
  // Disposal joins the existing proof promise, never a second handle or a timer per image.
  if (child.continuation) void deps.sharedGuests.track(wait)
  return wait
}

async function stopAcceptedAdapter(child: RuntimeChild): Promise<void> {
  await child.launch.pending?.acquired
  if (!child.adapter) throw new Error("replacement source has no accepted adapter cleanup handle")
  await child.adapter.terminate()
}

/** Stops a main image's native resources (threads, network, attachments, graphics, notifications, Worker). */
export function stopMainNativeResources(deps: MainStopHost, child: RuntimeChild): Promise<void> {
  if (child.nativeStopping) return child.nativeStopping
  const stopped = Promise.withResolvers<void>()
  child.nativeStopping = stopped.promise
  void stopMainNativeResourcesNow(deps, child).then(stopped.resolve, stopped.reject)
  return stopped.promise
}

async function stopMainNativeResourcesNow(deps: MainStopHost, child: RuntimeChild): Promise<void> {
  if (child.replacing) await deps.imageFence(child)
  if (child.stopped) return
  child.stopped = true
  const errors: unknown[] = []
  // Its queued thread launches fail now, even when it runs no thread image yet. Its other images
  // stop beside its main image; a process with none takes no extra turn before its own stop.
  deps.threads.cancel(child)
  const threadStops = hasThreadStops(child.sharedGuest) ? await deps.threads.stop(child) : []
  deps.disposeNetwork(child)
  // Socket detach, filesystem quiescence and the owner's acknowledgement, before terminate's
  // counted-message drain. The image fence usually joined them already.
  if (!child.revoked) await settleStop(() => revokeMainAttachments(child), errors)
  if (child.graphics) await settleStop(() => child.graphics!.retired(), errors)
  if (child.notifications) await deps.stopNotifications(child, errors)
  if (child.workerImage) await settleStop(() => terminateMainImage(deps.host, child), errors)
  await settleStop(
    () => child.controllerStopping?.pending ?? child.capturedControllerStop?.(),
    errors,
  )
  await settleStop(() => child.cleanup?.(), errors)
  for (const stopped of await Promise.allSettled(threadStops))
    if (stopped.status === "rejected") {
      if (child.replacing) errors.push(stopped.reason)
      else deps.host.report(stopped.reason)
    }
  if (errors.length) throw new AggregateError(errors, "Child native resource stop failed")
}

/** Full physical stop sequence for a main process image (normal exit, teardown, or non-in-place exec). */
export function runMainPhysicalStop(
  deps: MainStopHost,
  child: RuntimeChild,
  replacing: boolean,
): Promise<void> {
  child.companionResponder?.close()
  deps.pipeReturns.imageStopping(child.identity.rootPid, child.directoryToken)
  deps.host.revokeExecAccess(
    child.context.pid,
    workerProcessDirectoryId(child.transport),
    child.generation,
  )
  const stop = async () => {
    const errors: unknown[] = []
    if (child.replacing) await settleStop(() => stopAcceptedAdapter(child), errors)
    await settleStop(() => stopMainNativeResources(deps, child), errors)
    if (!replacing) settlePendingDirectoryDiagnostic(child.transport)
    if (errors.length) {
      // Cleanup after a failed terminate proves nothing: keep group memory and capacity.
      child.group?.failed()
      child.workerImage?.stopFailed(errors)
      stopMainUnproven(deps, child)
      throw new AggregateError(errors, "Child physical stop failed")
    }
    // The launch revocation backing stays strongly owned through physical guest stop.
    child.graphics = undefined
    child.audio = undefined
    child.media = undefined
    child.controllerNativeStop?.imageReturned()
    if (child.reaped) await child.reaped.catch(() => {})
    const ownerImage = child.ownerImage
    const exit = replacing ? Promise.withResolvers<boolean>() : undefined
    if (exit) child.execExit = exit.promise
    const proof = (proven: boolean) => {
      if (proven && ownerImage !== undefined) deps.host.notifyExecutionStopped(ownerImage)
      if (proven && !replacing) reclaimSettledDirectoryDiagnostic(child.transport)
      exit?.resolve(proven)
    }
    // An unproven group stop leaves an exec to the Worker's own exit proof.
    const proveByExit = () => {
      if (exit) void child.workerImage!.exitProof().then(proof)
    }
    if (child.group) child.group.stopped(() => proof(true), proveByExit)
    else if (exit) void child.workerImage!.exitProof().then(exit.resolve)
    if (ownerImage !== undefined) deps.host.processOwnerImageStopSettled(ownerImage)
    const unmapped = settleMainUnmapping(deps, child, replacing)
    if (unmapped) deps.unproven.retain(child, unmapped)
    if (deps.children.get(child.context.pid) === child) deps.children.delete(child.context.pid)
    child.continuationPin?.release()
    // Its accepted bytes stay with the root; its unused credit returns to other writers.
    child.output?.retire()
    deps.terminalOutputs.service(child.identity.rootPid)
    deps.host.retireController(child.context.pid, child.controller)
    child.adapter = undefined
  }
  const fence = replacing ? deps.imageFence(child) : deps.host.quiesceProcess(child.context.pid)
  return (fence ? fence.then(stop) : stop()).catch((error) => {
    if (!replacing) settlePendingDirectoryDiagnostic(child.transport)
    deps.onUnmapped?.(child, false)
    deps.host.failObservation(child.context.pid, error)
    child.group?.failed()
    child.workerImage?.stopFailed([error])
    stopMainUnproven(deps, child)
    throw error
  })
}

/**
 * Awaits the replaced main image's physical exit proof (and shared guest retirement if threaded),
 * then retires the predecessor filesystem context into the exec successor's context.
 */
export async function retireReplacedMainContext(
  deps: Pick<MainStopHost, "filesystem">,
  child: RuntimeChild,
  execSuccessor: () => WorkerProcessTransport | undefined,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return
  const cancelled = Promise.withResolvers<false>()
  const cancel = () => cancelled.resolve(false)
  signal.addEventListener("abort", cancel, { once: true })
  try {
    const proof = child.execExit!.then(async (proven) => {
      if (proven) await child.sharedGuest?.retiring
      return proven
    })
    const proven = await Promise.race([proof, cancelled.promise])
    if (signal.aborted) return
    if (!proven) throw new Error("outgoing Worker exit is unproven")
    const successor = execSuccessor()
    if (!successor) throw new Error("exec lost its successor before context retirement")
    await deps.filesystem.retirePredecessor!(
      child.filesystem,
      filesystemIdentity(successor).contextKey,
      signal,
    )
  } finally {
    signal.removeEventListener("abort", cancel)
  }
}

/**
 * A start request that never reached its Worker: release what it would have carried. The park
 * hold is the guest's from allocation, before any attachment exists, so its unposted witness is
 * given here too (it is idempotent after the park attachment's own).
 */
export function abortMainChildStartup(
  deps: Pick<
    MainStopHost,
    "sharedGuests" | "terminalOutputs" | "pipeReturns" | "disposeNetwork"
  > & {
    disposeNotifications(child: RuntimeChild): void
  },
  child: RuntimeChild,
): void {
  child.failed = true
  child.companionResponder?.close()
  child.continuationPin?.release()
  child.attachments?.detach(MAIN_THREAD, DetachWitness.UNPOSTED)
  child.attachments?.retire()
  if (child.sharedGuest && !child.sharedGuest.memory && !child.sharedGuest.retiring)
    abandonSharedGuest(deps.sharedGuests, child.sharedGuest)
  child.threadPark?.abortUnposted()
  const imageControls = child.imageControls
  child.imageControls = undefined
  imageControls?.releaseUnposted()
  child.output?.retire()
  deps.terminalOutputs.service(child.identity.rootPid)
  const settleOutput = child.settleOutput
  child.settleOutput = undefined
  settleOutput?.(true)
  const notificationHold = child.notificationHold
  child.notificationHold = undefined
  notificationHold?.abortUnposted()
  // A claimed in-place Worker (`workerRecord !== undefined`) is still alive and owns prior
  // generation pipe allocations; its real physical exit observer settles `pipeReturns` later.
  if (child.workerRecord === undefined) {
    deps.pipeReturns.workerExited(child.physicalWorker, true)
  }
  deps.disposeNotifications(child)
  deps.disposeNetwork(child)
}

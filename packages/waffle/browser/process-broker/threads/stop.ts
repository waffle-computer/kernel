import { AliasAdmission } from "../../../memory/shared-guest-phases.js"
import { readOutcome } from "../../../proc/outcome.js"
import type { RuntimeWorkerMessage } from "../../worker/contracts.js"
import type { WorkerMessageType } from "../../worker/message-types.js"
import type { RuntimeChild, ThreadImageRecord } from "../image-records.js"
import type { StopDrain, WorkerImage } from "../worker-image.js"
import { combineDrains } from "../workers/stop-drain.js"
import { DetachWitness } from "./attachments.js"
import type { ThreadLaunchHost } from "./launch.js"
import { processRuns, revokeMainAttachments } from "./main-revocation.js"
import { keepWorker } from "./reuse.js"
import { threadEndProven } from "./thread-end.js"
import { ThreadWorkerState, type ThreadWorkerRecord, type WorkerCharge } from "./worker-record.js"

// How a secondary thread ends, and how its Worker does. A thread that returned ends on the
// Worker's own proof (`THREAD_ENDED`), and may leave the Worker to the process's next thread. Every
// other one ends with its Worker.

/**
 * Stop every thread Worker of `main`'s process, after the process's own stop started: their
 * threads end and their aliases settle. Resolves once every alias stop started.
 */
export function stopThreadImages(host: ThreadLaunchHost, main: RuntimeChild): Promise<void>[] {
  const shared = main.sharedGuest
  if (!shared) return []
  const stops = Array.from(shared.workers, (worker) => stopThreadWorker(host, main, worker))
  if (shared.releaseSpare) stops.push(shared.releaseSpare())
  return stops
}

/**
 * Finish each selected bootstrap before closing its peers. Start every revocation in
 * one turn, then join the stops. The caller remains parked on its own live lane.
 */
export async function stopExecSiblings(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  caller: number,
  stopMain: () => Promise<void>,
): Promise<void> {
  const workers = Array.from(main.sharedGuest!.workers).filter(
    ({ thread }) => thread?.ownerImage !== caller,
  )
  const threads = workers.flatMap(({ thread }) => thread ?? [])
  const includeMain = main.ownerImage !== caller
  const bootstraps = threads.map(({ worker }) => worker.image.settleBootstrap())
  if (includeMain) bootstraps.push(main.workerImage!.settleBootstrap())
  await Promise.all(bootstraps)
  if (includeMain) void revokeMainAttachments(main)
  for (const thread of threads) thread.revocation ??= revokeThread(main, thread)
  const stops = workers.map((worker) => stopThreadWorker(host, main, worker))
  if (includeMain) stops.push(stopMain())
  const results = await Promise.allSettled(stops)
  for (const result of results) if (result.status === "rejected") throw result.reason
}

function joinAbortSettlement(
  first: Promise<void> | undefined,
  second: Promise<void> | undefined,
): Promise<void> | undefined {
  if (!first) return second
  if (!second) return first
  return Promise.allSettled([first, second]).then(() => {})
}

function resolveAbortOwnerRetire(
  host: ThreadLaunchHost,
  record: ThreadImageRecord,
): Promise<void> | undefined {
  if (record.ownerRetire) return record.ownerRetire
  if (record.ownerImage === undefined) return undefined
  const retired = host.images.retireProcessOwnerImage(record.ownerImage)
  record.ownerRetire = retired
  return retired
}

function finishAbortedWorker(
  main: RuntimeChild,
  worker: ThreadWorkerRecord,
  ownerRetire: Promise<void> | undefined,
): void {
  if (worker.stopping) return
  if (!ownerRetire) {
    workerLeft(main, worker)
    return
  }
  const leave = () => workerLeft(main, worker)
  void ownerRetire.then(leave, leave)
}

/**
 * A thread image whose start was never posted: release what it attached and its admission. A
 * refused post aborts its image, and then so does the launch that posted it. Returns a settlement
 * promise whenever Worker cleanup or owner retirement (`IMAGE_SETTLED`) is still in flight.
 */
export function abortThreadImage(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  record: ThreadImageRecord,
): Promise<void> | undefined {
  const { worker } = record
  if (record.posted) return undefined
  if (worker.thread !== record) return record.abortSettling
  worker.state = ThreadWorkerState.STOPPING
  record.companionResponder?.close()
  let ownerRetire: Promise<void> | undefined
  try {
    main.attachments?.detach(record, DetachWitness.UNPOSTED)
    ownerRetire = resolveAbortOwnerRetire(host, record)
    record.threadPark.abortUnposted()
    // A stop that began first ends the Worker, settles its alias and reports its own failure.
    if (worker.stopping) {
      record.abortSettling = joinAbortSettlement(worker.stopping, ownerRetire)
      return record.abortSettling
    }
    const terminated = worker.image.acquired
      ? worker.image.terminate(true, undefined, () => {}, workerDrain(worker))
      : undefined
    // An alias never launched aborts with its admission: no Worker was given its memory. A
    // launched alias may be held by its Worker, so it settles on the Worker's exit proof.
    if (worker.ticket.admission === AliasAdmission.Admitted) {
      terminated?.catch((error) => host.images.report(error))
      worker.ticket.abort()
      worker.alias.abortBeforeTransfer()
      settleCharges(worker.charges, true)
      host.pipeReturns.workerExited(worker, true)
      record.abortSettling = ownerRetire
      return ownerRetire
    }
    host.workers.threads?.leaving(worker)
    const workerStop = stopAbortedAlias(host, worker, terminated)
    workerStop.catch((error) => host.images.report(error))
    const settled = joinAbortSettlement(workerStop, ownerRetire) ?? workerStop
    worker.stopping = settled.finally(() => workerLeft(main, worker))
    record.abortSettling = worker.stopping
    return worker.stopping
  } finally {
    threadLeft(host, main, record, true)
    finishAbortedWorker(main, worker, ownerRetire)
  }
}

/** Settle what the Worker's threads left mapped. The emptied list keeps none of their buffers. */
function settleCharges(charges: WorkerCharge[], proven: boolean): void {
  for (const settle of charges.splice(0)) settle(proven)
}

async function stopAbortedAlias(
  host: ThreadLaunchHost,
  worker: ThreadWorkerRecord,
  terminated: Promise<void> | undefined,
): Promise<void> {
  const { alias, charges, image } = worker
  let proven = false
  try {
    await alias.stop({
      idle: () => {},
      terminate: async () => {
        await terminated
        proven = await exitProof(image)
        if (!proven) throw unprovenExit()
      },
      cleanup: () => {},
    })
  } finally {
    settleCharges(charges, proven)
    host.pipeReturns.workerExited(worker, proven)
  }
}

/**
 * The thread's guest is over. If its Worker can prove that nothing of the thread is left running,
 * the thread ends on that proof and the Worker may wait for the process's next thread. Otherwise,
 * or once the limit passes, the thread ends with the Worker.
 */
export async function threadReturned(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  record: ThreadImageRecord,
  report: Extract<RuntimeWorkerMessage, { type: typeof WorkerMessageType.THREAD_RETURNED }>,
): Promise<void> {
  const { worker } = record
  const { error, cleanupErrors = [] } = report
  if (error && !threadEnding(main, worker)) reportFailure(host, record, error)
  if (cleanupErrors.length) reportFailure(host, record, cleanupErrors.join("; "))
  if (worker.state !== ThreadWorkerState.RUNNING) return
  record.stopBegan.resolve()
  const clean = record.entered && !error && !cleanupErrors.length
  if (clean && worker.provesEnd && main.attachments?.canEnd(record)) {
    worker.state = ThreadWorkerState.ENDING
    startRevocation(main, record)
    const proven = await threadEndProven(worker)
    // A stop that began meanwhile ends the thread itself.
    if (proven && worker.state === ThreadWorkerState.ENDING) {
      worker.ending = endThread(host, main, record)
      if (await leftIdle(host, main, record, worker.ending)) return
    }
  }
  await stopThreadWorker(host, main, worker)
}

/** Whether the thread ended cleanly and its Worker now waits for the process's next thread. */
async function leftIdle(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  { over, worker }: ThreadImageRecord,
  ending: Promise<void>,
): Promise<boolean> {
  const { threads: pool } = host.workers
  const ended = await ending.then(
    () => true,
    () => false, // The Worker's stop joins the same end and fails with it.
  )
  if (!ended || !pool) return false
  const stop = () => stopIdleWorker(host, main, worker)
  if (!keepWorker(main, worker, pool, host.reservations, stop)) return false
  over.resolve()
  return true
}

function stopIdleWorker(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  worker: ThreadWorkerRecord,
): void {
  stopThreadWorker(host, main, worker).catch((error) => host.images.report(error))
}

/**
 * The Worker failed outside any thread, so no thread answers for it and none may run on it again.
 * A thread that already took it keeps it until that thread ends.
 */
export function workerFailed(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  worker: ThreadWorkerRecord,
  failure: string,
): void {
  host.images.report(new Error(`a thread Worker failed after its thread ended: ${failure}`))
  worker.failed = true
  if (worker.state === ThreadWorkerState.IDLE) stopIdleWorker(host, main, worker)
}

function reportFailure(host: ThreadLaunchHost, { tid }: ThreadImageRecord, failure: string): void {
  host.images.report(new Error(`thread ${tid}: ${failure}`))
}

/**
 * Whether the thread's process ends or the page stops its Worker. What the thread still needed to
 * start may then be revoked under it at any step, so its error is no failure to report.
 */
function threadEnding(main: RuntimeChild, worker: ThreadWorkerRecord): boolean {
  return worker.state === ThreadWorkerState.STOPPING || readOutcome(main.context.outcome) !== null
}

/** Nothing in the revocation needs the proof, so it runs beside the wait for it. */
function startRevocation(main: RuntimeChild, record: ThreadImageRecord): void {
  void record.worker.image.settleBootstrap().then(() => {
    record.revocation ??= revokeThread(main, record)
    // The stop joins the same settlement and reports its failure.
    record.revocation.catch(() => {})
  })
}

/**
 * Stop one thread Worker and the thread that has it, if any: revoke the thread's attachments, end
 * the Worker, and settle its alias once its exit is proven. An unproven exit keeps the backing
 * charged as debt.
 */
export function stopThreadWorker(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  worker: ThreadWorkerRecord,
): Promise<void> {
  const { thread } = worker
  if (worker.state === ThreadWorkerState.IDLE) host.workers.threads?.leaving(worker)
  worker.state = ThreadWorkerState.STOPPING
  worker.ended.resolve(false)
  // An end that began finishes first: everything of the thread is freed there, once.
  const stop = worker.ending
    ? () => stopEndedWorker(host, worker, worker.ending!)
    : () => stopRunningWorker(host, main, worker, thread!)
  worker.stopping ??= stop().finally(() => workerLeft(main, worker))
  thread?.stopBegan.resolve()
  return worker.stopping
}

/** Stop a Worker whose thread ended, or is ending, on its own proof. */
async function stopEndedWorker(
  host: ThreadLaunchHost,
  worker: ThreadWorkerRecord,
  ending: Promise<void>,
): Promise<void> {
  const { alias, charges, image } = worker
  let proven = false
  try {
    await alias.stop({
      idle: () => ending,
      terminate: async () => {
        await image.terminate(true, undefined, () => {}, workerDrain(worker))
        proven = await exitProof(image)
        if (!proven) throw unprovenExit()
      },
      cleanup: () => {},
    })
  } finally {
    settleCharges(charges, proven)
    host.pipeReturns.workerExited(worker, proven)
  }
}

/** Stop a Worker whose thread may still run, which ends the thread with it. */
async function stopRunningWorker(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  worker: ThreadWorkerRecord,
  record: ThreadImageRecord,
): Promise<void> {
  const { image } = worker
  const drain = await revokedDrain(host, main, record)
  let proven = false
  try {
    await worker.alias.stop({
      idle: () => record.revocation!,
      terminate: async () => {
        // A thread that returned has no guest code left to unwind; one its process stops does.
        const returned = image.guestEnded
        await image.terminate(
          returned || main.replacing === true,
          undefined,
          () => host.images.signalStop(main.context.pid),
          workerDrain(worker, drain),
        )
        if (record.ownerImage !== undefined)
          host.images.processOwnerImageStopSettled(record.ownerImage)
        proven = await exitProof(image)
        if (!proven) throw unprovenExit(record.tid)
        if (record.sibling) (await host.filesystem.endLane!(record.sibling))()
      },
      cleanup: () => {},
    })
  } finally {
    settleCharges(worker.charges, proven)
    host.pipeReturns.workerExited(worker, proven)
    main.attachments?.detach(record, proven ? DetachWitness.STOPPED : DetachWitness.UNPROVEN)
    threadLeft(host, main, record, proven)
  }
}

/**
 * What the Worker's stop drains: the port of the thread it ends, and those of ended threads whose
 * messages are still on their way.
 */
function workerDrain({ late }: ThreadWorkerRecord, thread?: StopDrain): StopDrain {
  return combineDrains(late, thread)
}

/** Settle the thread's revocation. Returns what its attachment port still has to drain. */
async function revokedDrain(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  record: ThreadImageRecord,
): Promise<StopDrain | undefined> {
  // As main's stop does, an unstarted bootstrap is retired before any of its ports' peers close.
  if (!record.revocation) await record.worker.image.settleBootstrap()
  record.revocation ??= revokeThread(main, record)
  // The revoked owner attachment closed the image to new claims: what it counted is drained.
  let retired = false
  await record.revocation.then(
    () => void (retired = true),
    (error) => host.images.report(error),
  )
  if (record.ownerImage === undefined) return undefined
  return host.images.processOwnerImageDrain(
    record.ownerImage,
    () => retired,
    () => processRuns(main),
  )
}

/**
 * The Worker proved `record`'s thread over: free everything that was the thread's. What its Worker
 * still maps stays charged to the Worker record until the Worker's exit.
 */
async function endThread(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  record: ThreadImageRecord,
): Promise<void> {
  const { charges, image } = record.worker
  try {
    const drain = await revokedDrain(host, main, record)
    image.endThread()
    record.worker.late = record.worker.late.concat(drain ?? []).filter(({ pending }) => pending())
    const unmapped = record.sibling && (await host.filesystem.endLane!(record.sibling))
    if (unmapped) charges.push((proven) => proven && unmapped())
  } finally {
    for (const charge of main.attachments?.end(record) ?? []) charges.push(charge)
    threadLeft(host, main, record, true)
  }
}

/**
 * The thread is over: its id and its place in the process are free. `proven` says that nothing of
 * it can still run a transfer on a pipe. An abort can end a thread whose Worker is being stopped.
 */
function threadLeft(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  record: ThreadImageRecord,
  proven: boolean,
): void {
  const { worker } = record
  if (worker.thread !== record) return
  record.companionResponder?.close()
  worker.thread = undefined
  const { rootPid } = main.identity
  if (proven) host.pipeReturns.imageStopped(rootPid, record)
  else host.pipeReturns.imageUnproven(rootPid, record)
  main.sharedGuest?.threads.delete(record.tid)
  record.output?.retire()
  record.started.resolve(false)
  host.terminalOutputs.service(rootPid)
}

/** The Worker is gone, or its exit can't be proven: its place on the page is free. */
function workerLeft(main: RuntimeChild, worker: ThreadWorkerRecord): void {
  main.sharedGuest?.workers.delete(worker)
  worker.exited.resolve()
}

function revokeThread(main: RuntimeChild, record: ThreadImageRecord): Promise<void> {
  try {
    return main.attachments?.revoke(record) ?? Promise.resolve()
  } catch {
    // revoke records the joined settlement before rethrowing a synchronous refusal.
    return main.attachments!.revoke(record)
  }
}

function unprovenExit(tid?: number): Error {
  return new Error(
    `${tid === undefined ? "an unstarted thread" : `thread ${tid}`}'s Worker exit is unproven`,
  )
}

/** Whether the Worker's physical exit was proven; its `whenExited` settles once either way. */
function exitProof(image: WorkerImage): Promise<boolean> {
  const { observer } = image.detachExitObserver()
  const { promise, resolve } = Promise.withResolvers<boolean>()
  observer.whenExited(resolve)
  return promise
}

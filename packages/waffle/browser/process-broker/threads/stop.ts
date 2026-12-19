import { AliasAdmission } from "../../../memory/shared-guest-phases.js"
import { readOutcome } from "../../../proc/outcome.js"
import type { RuntimeWorkerMessage } from "../../worker/contracts.js"
import type { WorkerMessageType } from "../../worker/message-types.js"
import type { RuntimeChild, ThreadImageRecord } from "../image-records.js"
import type { WorkerImage } from "../worker-image.js"
import { DetachWitness } from "./attachments.js"
import type { ThreadLaunchHost } from "./launch.js"
import { processRuns, revokeMainAttachments } from "./main-revocation.js"
import { threadEndProven } from "./thread-end.js"
import { ThreadWorkerState, type ThreadWorkerRecord } from "./worker-record.js"

// How a secondary thread ends, and how its Worker does. A thread that returned ends on the
// Worker's own proof (`THREAD_ENDED`); every other one ends with its Worker.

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

/**
 * A thread image whose start was never posted: release what it attached and its admission. A
 * refused post aborts its image, and then so does the launch that posted it.
 */
export function abortThreadImage(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  record: ThreadImageRecord,
): void {
  const { worker } = record
  if (record.posted || worker.thread !== record) return
  worker.state = ThreadWorkerState.STOPPING
  try {
    main.attachments?.detach(record, DetachWitness.UNPOSTED)
    record.threadPark.abortUnposted()
    // A stop that began first ends the Worker, settles its alias and reports its own failure.
    if (worker.stopping) return
    const terminated = worker.image.acquired
      ? worker.image.terminate(true, undefined, () => {})
      : undefined
    // An alias never launched aborts with its admission: no Worker was given its memory. A
    // launched alias may be held by its Worker, so it settles on the Worker's exit proof.
    if (worker.ticket.admission === AliasAdmission.Admitted) {
      terminated?.catch((error) => host.images.report(error))
      worker.ticket.abort()
      worker.alias.abortBeforeTransfer()
      return
    }
    worker.stopping = stopAbortedAlias(worker, terminated).finally(() => workerLeft(main, worker))
    worker.stopping.catch((error) => host.images.report(error))
  } finally {
    threadLeft(host, main, record, true)
    if (!worker.stopping) workerLeft(main, worker)
  }
}

async function stopAbortedAlias(
  { alias, image }: ThreadWorkerRecord,
  terminated: Promise<void> | undefined,
): Promise<void> {
  await alias.stop({
    idle: () => {},
    terminate: async () => {
      await terminated
      if (!(await exitProof(image))) throw unprovenExit()
    },
    cleanup: () => {},
  })
}

/**
 * The thread's guest is over. If its Worker can prove that nothing of the thread is left running,
 * the thread ends on that proof. Otherwise, or once the limit passes, it ends with the Worker.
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
  let ended = false
  if (clean && worker.provesEnd && main.attachments?.canEnd(record)) {
    worker.state = ThreadWorkerState.ENDING
    startRevocation(main, record)
    ended = await threadEndProven(worker)
  }
  await stopThreadWorker(host, main, worker, ended)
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
 * Stop one thread Worker and the thread that has it: revoke the thread's attachments, end the
 * Worker, and settle its alias once its exit is proven. An unproven exit keeps the backing charged
 * as debt. `ended` says the Worker already proved its thread over.
 */
export function stopThreadWorker(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  worker: ThreadWorkerRecord,
  ended = false,
): Promise<void> {
  const { thread } = worker
  worker.state = ThreadWorkerState.STOPPING
  worker.ended.resolve(false)
  worker.stopping ??= stopThreadWorkerNow(host, main, worker, thread!, ended).finally(() =>
    workerLeft(main, worker),
  )
  thread?.stopBegan.resolve()
  return worker.stopping
}

async function stopThreadWorkerNow(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  worker: ThreadWorkerRecord,
  record: ThreadImageRecord,
  ended: boolean,
): Promise<void> {
  const { image } = worker
  // As main's stop does, an unstarted bootstrap is retired before any of its ports' peers close.
  if (!record.revocation) await image.settleBootstrap()
  record.revocation ??= revokeThread(main, record)
  // The revoked owner attachment closed the image to new claims: what it counted is drained.
  let retired = false
  await record.revocation.then(
    () => void (retired = true),
    (error) => host.images.report(error),
  )
  const drain =
    record.ownerImage === undefined
      ? undefined
      : host.images.processOwnerImageDrain(
          record.ownerImage,
          () => retired,
          () => processRuns(main),
        )
  let proven = false
  try {
    await worker.alias.stop({
      idle: () => (ended ? endThread(host, main, record) : record.revocation!),
      terminate: async () => {
        // A thread that returned has no guest code left to unwind; one its process stops does.
        const returned = image.guestEnded
        await image.terminate(
          returned || main.replacing === true,
          undefined,
          () => host.images.signalStop(main.context.pid),
          drain,
        )
        if (!ended && record.ownerImage !== undefined)
          host.images.processOwnerImageStopSettled(record.ownerImage)
        proven = await exitProof(image)
        if (!proven) throw unprovenExit(record.tid)
        if (!ended && record.sibling) (await host.filesystem.endLane!(record.sibling))()
      },
      cleanup: () => {},
    })
  } finally {
    for (const settle of worker.charges) settle(proven)
    if (!ended) {
      main.attachments?.detach(record, proven ? DetachWitness.STOPPED : DetachWitness.UNPROVEN)
      threadLeft(host, main, record, proven)
    }
  }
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
    image.endThread()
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

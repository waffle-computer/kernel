import { afterEach, expect, test } from "bun:test"
import { IDLE_THREAD_WORKER_MS } from "../core/control/thread-limits.js"
import { initializeBootstrapClaim } from "../core/control/bootstrap-claim.ts"
import { GroupPlan, pages } from "../memory/reservations.js"
import { AliasAdmission } from "../memory/shared-guest-phases.js"
import { outcomeWord } from "../proc/outcome.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import {
  isBuiltinPreview1Source,
  RuntimeService,
  serviceWorkerSource,
  type WorkerSource,
} from "../browser/worker/source.js"
import { IMAGE_PRELOAD, MAIN_PRELOAD } from "../browser/worker/preload.js"
import { preloadImage, requestedProcessModules } from "../browser/worker/dependencies.js"
import { clearHeldGuest } from "../browser/worker/held-guest.js"
import type { RuntimeWorkerRequest } from "../browser/worker/contracts.js"
import { PreloadedImage } from "../browser/process-broker/exec/preloaded-image.js"
import { WorkerImage, type PreparedWorker } from "../browser/process-broker/worker-image.js"
import { ReadyWorkerPool } from "../browser/process-broker/worker-pool.js"
import { SpareWorkerSlot } from "../browser/process-broker/workers/spare-worker.js"
import { ThreadWorkerPool } from "../browser/process-broker/threads/worker-pool.js"
import type { SharedGuestImages } from "../browser/process-broker/image-records.js"
import { createRuntime } from "../runtime.js"
import { splitGraph } from "../tooling/runtime-size.js"
import { FakeLocks } from "../../../tools/waffle-sim/origin/locks.ts"
import {
  ControlledSpareWorker,
  flushMicrotasks,
  isImagePreloadMessage,
  isMainPreloadMessage,
  isPreview1WorkerOptions,
  onLaterMacrotask,
  quotaExceededError,
} from "./fixtures/main-spare-harness.js"
import { manualClock } from "./fixtures/manual-clock.js"
import { testReservations } from "./fixtures/shared-memory-platform.js"
import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js"

useGlobalWorkerRestore(afterEach)

const MINIMAL_MODULE = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0))
const TWO_PAGE_MAX = 2

function builtinPreview1(): WorkerSource {
  return serviceWorkerSource(RuntimeService.Preview1, undefined)
}

function createPoolFixture(options?: { readonly canSpeculateMain?: () => boolean }) {
  const locks = new FakeLocks()
  const { clock, advance } = manualClock()
  const errors: unknown[] = []
  const created: ControlledSpareWorker[] = []
  let nextId = 1
  const pool = new ReadyWorkerPool({
    report: (error) => errors.push(error),
    canSpeculateMain: options?.canSpeculateMain,
    mainSpareClock: clock,
    mainSpareLocks: () => locks as unknown as LockManager,
  })
  const installWorkers = (factory?: (id: string) => ControlledSpareWorker) =>
    swapGlobalWorker(
      class {
        constructor(_url: string | URL, _opts?: WorkerOptions) {
          const id = `spare-${nextId++}`
          const controlled = factory
            ? factory(id)
            : new ControlledSpareWorker({ locks, clientId: id })
          created.push(controlled)
          return controlled.asWorker()
        }
      },
    )
  return { locks, clock, advance, errors, created, pool, installWorkers }
}

test("isBuiltinPreview1Source requires strict identity against the built-in Preview 1 factory", () => {
  const builtin = builtinPreview1()
  expect(isBuiltinPreview1Source(builtin)).toBe(true)
  expect(isBuiltinPreview1Source(() => ({}) as Worker)).toBe(false)
  expect(isBuiltinPreview1Source(new URL("../browser/preview1-worker.ts", import.meta.url))).toBe(
    false,
  )
  expect(isBuiltinPreview1Source("https://example.test/preview1-worker.js")).toBe(false)
  expect(isBuiltinPreview1Source(serviceWorkerSource(RuntimeService.Filesystem, undefined))).toBe(
    false,
  )
  expect(isBuiltinPreview1Source(serviceWorkerSource(RuntimeService.Display, undefined))).toBe(
    false,
  )
})

test("no spare starts until every waiting launch has tried again", () => {
  const { pool, created, installWorkers } = createPoolFixture()
  const restore = installWorkers()
  try {
    const first = pool.holdFills()
    const second = pool.holdFills()
    pool.fillMain(builtinPreview1())
    first()
    // A second release of the same hold does not count for the other launch.
    first()
    expect(created).toHaveLength(0)
    second()
    expect(created).toHaveLength(1)
    expect(pool.holdsFills).toBe(false)
  } finally {
    pool.dispose()
    restore()
  }
})

test("a clean spare selects no process modules, and an image's preload selects private ones", () => {
  const imageMessages: unknown[] = []
  const loadedModes: boolean[] = []
  const fallbackSentinel = { client: Promise.resolve(), host: Promise.resolve() } as never
  const preloadedSentinel = { client: Promise.resolve(), host: Promise.resolve() } as never
  const runtimeReq = {
    module: MINIMAL_MODULE,
    runtimeProcess: {},
  } as unknown as RuntimeWorkerRequest
  const requested = () => requestedProcessModules(runtimeReq, undefined, () => fallbackSentinel)
  try {
    expect(requested()).toBe(fallbackSentinel)
    preloadImage(
      { module: MINIMAL_MODULE },
      {
        send: (message) => imageMessages.push(message),
        loadModules: (shared) => {
          loadedModes.push(shared)
          return preloadedSentinel
        },
      },
    )
    expect(loadedModes).toEqual([false])
    expect(imageMessages).toEqual([{ type: WorkerMessageType.IMAGE_PRELOADED, errno: 0 }])
    expect(requested()).toBe(preloadedSentinel)
  } finally {
    // The preload left an instance that the next image of this process would enter.
    clearHeldGuest()
  }
})

test("MAIN_PRELOAD followed by IMAGE_PRELOAD chains sequentially inside preview1-worker", async () => {
  const realEntryUrl = new URL("../browser/preview1-worker.ts", import.meta.url)
  const worker = new Worker(realEntryUrl, { type: "module" })
  const received: unknown[] = []
  const preloaded = Promise.withResolvers<void>()
  try {
    worker.onmessage = ({ data }: MessageEvent<unknown>) => {
      received.push(data)
      if (
        typeof data === "object" &&
        data !== null &&
        "type" in data &&
        data.type === "image-preloaded"
      ) {
        preloaded.resolve()
      }
    }
    worker.onerror = (event) => {
      event.preventDefault()
      preloaded.reject(event.error ?? new Error(event.message))
    }
    // Post MAIN_PRELOAD immediately followed by IMAGE_PRELOAD without awaiting in between.
    worker.postMessage({ type: MAIN_PRELOAD })
    worker.postMessage({ type: IMAGE_PRELOAD, module: MINIMAL_MODULE })
    await preloaded.promise
    expect(received).toContainEqual({ type: "image-preloaded", errno: 0 })
  } finally {
    worker.terminate()
  }
})

test("refill stays suppressed until physical exit proof settles and expires after 30 s idle", async () => {
  const { advance, created, pool, installWorkers, errors } = createPoolFixture()
  const restore = installWorkers()
  const source = builtinPreview1()
  try {
    pool.fillMain(source)
    expect(created).toHaveLength(1)
    const first = created[0]!
    expect(isMainPreloadMessage(first.posted[0])).toBe(true)
    expect(first.lifetimeArm).toBeDefined()
    expect(pool.hasMainSpare()).toBe(true)
    // Public secondary-thread idle predicate stays false for a clean main spare.
    expect(pool.isIdle(first.asWorker())).toBe(false)
    await flushMicrotasks()

    // One millisecond before 30 s: spare stays standing.
    advance(IDLE_THREAD_WORKER_MS - 1)
    expect(pool.hasMainSpare()).toBe(true)
    expect(first.terminated).toBe(false)

    // At 30 s: idle expiry triggers terminate(), holding physical exit proof open.
    advance(1)
    expect(pool.hasMainSpare()).toBe(false)
    expect(first.terminated).toBe(true)
    expect(pool.hasPendingMainSpareStop()).toBe(true)

    // Even after terminate() returned, refill MUST remain suppressed until exit proof settles.
    pool.fillMain(source)
    expect(created).toHaveLength(1)

    // Complete physical exit proof on a later macrotask.
    const settled = pool.settleMainSpare()
    onLaterMacrotask(() => first.completePhysicalExit())
    await settled
    expect(pool.hasPendingMainSpareStop()).toBe(false)

    // Now refill succeeds cleanly.
    pool.fillMain(source)
    expect(created).toHaveLength(2)
    const second = created[1]!
    await flushMicrotasks()

    // Disposal settles the unused second spare without any ThreadWorkerPool instantiated.
    expect(pool.threads).toBeUndefined()
    pool.dispose()
    expect(second.terminated).toBe(true)
    let disposedDone = false
    const settlement = pool.settled().then(() => {
      disposedDone = true
    })
    await flushMicrotasks()
    expect(disposedDone).toBe(false)
    onLaterMacrotask(() => second.completePhysicalExit())
    await settlement
    expect(disposedDone).toBe(true)
    expect(errors).toEqual([])
  } finally {
    for (const worker of created) worker.completePhysicalExit()
    pool.dispose()
    restore()
  }
})

test("in-flight lifetime report and post-identification onerror across await are handled continuously", async () => {
  const { locks, created, pool, installWorkers } = createPoolFixture()
  const restore = installWorkers(
    (id) => new ControlledSpareWorker({ locks, clientId: id, autoIdentify: false }),
  )
  const source = builtinPreview1()
  const reservations = testReservations()
  try {
    // Part A: lifetime report arrives AFTER takePrepared() and construct(), during an await before publish().
    pool.fillMain(source)
    await flushMicrotasks()
    const spareA = created[0]!
    const preparedA = pool.takePrepared(source)!
    expect(preparedA).toBeDefined()
    expect(preparedA.exit.provable).toBe(false)

    const claimA = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
    initializeBootstrapClaim(claimA)
    const imageA = new WorkerImage(
      { pid: 10, parentPid: 1, job: 1, generation: 1, executable: "/a", at: {} },
      new BigInt64Array(1),
      claimA,
      outcomeWord(),
      { recoverReservations() {}, acknowledgeWorkerStopped() {} },
    )
    const ticketA = reservations.admit({
      pid: 10,
      executable: "/a",
      guest: { kind: "declared", memories: [] },
      group: GroupPlan.NONE,
      controls: false,
      connection: false,
    })
    imageA.construct(
      pool,
      source,
      () => ticketA.launched(),
      undefined,
      () => {},
      preparedA,
    )
    // Report arrives across an await BEFORE publish().
    await Promise.resolve()
    spareA.emitLifetimeReport(spareA.clientId)
    expect(imageA.exitProvable).toBe(true)
    await imageA.terminate(true, undefined, () => {})
    const detachedA = imageA.detachExitObserver()
    const proofA = Promise.withResolvers<boolean>()
    detachedA.observer.whenExited((proven) => {
      detachedA.settleTicket(proven)
      proofA.resolve(proven)
    })
    onLaterMacrotask(() => spareA.completePhysicalExit())
    expect(await proofA.promise).toBe(true)

    // Part B: post-identification onerror fires across an await AFTER exit.provable is already true.
    pool.fillMain(source)
    await flushMicrotasks()
    const spareB = created[1]!
    spareB.emitLifetimeReport(spareB.clientId)
    const preparedB = pool.takePrepared(source)!
    expect(preparedB.exit.provable).toBe(true)

    const claimB = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
    initializeBootstrapClaim(claimB)
    const imageB = new WorkerImage(
      { pid: 11, parentPid: 1, job: 1, generation: 1, executable: "/b", at: {} },
      new BigInt64Array(1),
      claimB,
      outcomeWord(),
      { recoverReservations() {}, acknowledgeWorkerStopped() {} },
    )
    const ticketB = reservations.admit({
      pid: 11,
      executable: "/b",
      guest: { kind: "declared", memories: [] },
      group: GroupPlan.NONE,
      controls: false,
      connection: false,
    })
    imageB.construct(
      pool,
      source,
      () => ticketB.launched(),
      undefined,
      () => {},
      preparedB,
    )
    // Error fires across an await even though exit.provable is already true!
    await Promise.resolve()
    const crash = new Error("worker crashed after identification before publish")
    const delivered = spareB.deliverError("worker crashed", crash)
    expect(delivered.prevented).toBe(true)

    const pubFailures: unknown[] = []
    const postsBefore = spareB.posted.length
    expect(() =>
      imageB.publish(
        {
          module: MINIMAL_MODULE,
          args: [],
          env: {},
          filesystem: { port: new MessageChannel().port1 } as never,
        } as unknown as RuntimeWorkerRequest,
        undefined,
        undefined,
        {
          message() {},
          error() {},
          publicationFailed(error) {
            pubFailures.push(error)
          },
        },
      ),
    ).toThrow(crash)
    expect(pubFailures).toEqual([crash])
    // Dead Worker must NOT receive a bootstrap post.
    expect(spareB.posted.length).toBe(postsBefore)
    await imageB.terminate(true, undefined, () => {})
    const detachedB = imageB.detachExitObserver()
    const proofB = Promise.withResolvers<boolean>()
    detachedB.observer.whenExited((proven) => {
      detachedB.settleTicket(proven)
      proofB.resolve(proven)
    })
    onLaterMacrotask(() => spareB.completePhysicalExit())
    expect(await proofB.promise).toBe(true)
  } finally {
    for (const worker of created) worker.completePhysicalExit()
    pool.dispose()
    reservations.dispose()
    restore()
  }
})

test("PreloadedImage adopts a PreparedWorker without re-arming lifetime and routes pre-post failure to stopUnassigned", async () => {
  const { created, pool, installWorkers, errors } = createPoolFixture()
  const restore = installWorkers()
  const source = builtinPreview1()
  const reservations = testReservations()
  try {
    const baseline = reservations.snapshot().reservedBytes
    // Part A: Successful adoption omits lifetime on IMAGE_PRELOAD and reuses WorkerExitObserver.
    pool.fillMain(source)
    await flushMicrotasks()
    const spareA = created[0]!
    const preparedA = pool.takePrepared(source)!
    const ticketA = reservations.admit({
      pid: 20,
      executable: "/exec-a",
      guest: {
        kind: "declared",
        memories: [
          {
            kind: "private",
            origin: "defined",
            initialPages: pages(1),
            maximumPages: pages(TWO_PAGE_MAX),
          },
        ],
      },
      group: GroupPlan.NONE,
      controls: false,
      connection: false,
    })
    const preloadedA = new PreloadedImage(
      MINIMAL_MODULE,
      ticketA,
      preparedA,
      (error) => errors.push(error),
      undefined,
      (abandoned) => pool.stopUnassigned(abandoned),
    )
    await preloadedA.ready()
    const imagePreload = spareA.posted.find(isImagePreloadMessage)
    expect(imagePreload).toBeDefined()
    expect(imagePreload?.lifetime).toBeUndefined()
    const handed = preloadedA.handOver()
    expect(handed.exit).toBe(preparedA.exit)
    // Continuous interim error handler installed by handOver() catches errors before construct().
    expect(spareA.deliverError("late error", new Error("post-handover error")).prevented).toBe(true)
    expect(handed.interim?.failure).toBeDefined()
    spareA.completePhysicalExit()
    handed.charge!.stopped(true)
    expect(reservations.snapshot().reservedBytes).toBe(baseline)

    // Part B: Pre-post failure on an already-armed spare routes through stopUnassigned().
    pool.fillMain(source)
    await flushMicrotasks()
    const spareB = created[1]!
    const preparedB = pool.takePrepared(source)!
    const ticketB = reservations.admit({
      pid: 21,
      executable: "/exec-b",
      guest: {
        kind: "declared",
        memories: [
          {
            kind: "private",
            origin: "defined",
            initialPages: pages(1),
            maximumPages: pages(TWO_PAGE_MAX),
          },
        ],
      },
      group: GroupPlan.NONE,
      controls: false,
      connection: false,
    })
    const refuseLaunch = new Error("ticket launch refused before post")
    const failingTicket = {
      ...ticketB,
      launched() {
        throw refuseLaunch
      },
    }
    expect(
      () =>
        new PreloadedImage(
          MINIMAL_MODULE,
          failingTicket,
          preparedB,
          (error) => errors.push(error),
          undefined,
          (abandoned) => pool.stopUnassigned(abandoned),
        ),
    ).toThrow(refuseLaunch)
    expect(ticketB.admission).toBe(AliasAdmission.Admitted)
    ticketB.abort()
    expect(reservations.snapshot().reservedBytes).toBe(baseline)
    // No IMAGE_PRELOAD was posted; Worker was routed to stopUnassigned and awaits exit proof.
    expect(spareB.posted.some(isImagePreloadMessage)).toBe(false)
    expect(spareB.terminated).toBe(true)
    expect(pool.hasPendingMainSpareStop()).toBe(true)
    // Refill remains suppressed while stopUnassigned awaits physical exit proof.
    pool.fillMain(source)
    expect(created).toHaveLength(2)

    let settled = false
    const poolDone = pool.settled().then(() => {
      settled = true
    })
    await flushMicrotasks()
    expect(settled).toBe(false)
    onLaterMacrotask(() => spareB.completePhysicalExit())
    await poolDone
    expect(settled).toBe(true)
    expect(errors).toEqual([])
  } finally {
    for (const worker of created) worker.completePhysicalExit()
    pool.dispose()
    reservations.dispose()
    restore()
  }
})

test("failed main spare terminate() suppresses refill and surfaces at pool.settled() without threads", async () => {
  const { locks, created, pool, installWorkers, errors } = createPoolFixture()
  let terminateAttempts = 0
  const restore = installWorkers(
    (id) =>
      new ControlledSpareWorker({
        locks,
        clientId: id,
        onTerminate: () => {
          terminateAttempts++
          throw new Error("terminate refused")
        },
      }),
  )
  const source = builtinPreview1()
  try {
    pool.fillMain(source)
    await flushMicrotasks()
    expect(created).toHaveLength(1)
    pool.dispose()
    await flushMicrotasks()
    expect(terminateAttempts).toBe(1)
    pool.fillMain(source)
    expect(created).toHaveLength(1)
    expect(pool.threads).toBeUndefined()
    await expect(pool.settled()).rejects.toThrow("terminate refused")
    expect(terminateAttempts).toBeGreaterThanOrEqual(2)
    expect(errors.length).toBeGreaterThanOrEqual(2)
  } finally {
    for (const worker of created) worker.completePhysicalExit()
    restore()
  }
})

test("a request for a Worker slot stops the main spare, then the thread spare, and waits for neither", async () => {
  const { created, pool, installWorkers } = createPoolFixture()
  const threads = new ThreadWorkerPool(() => {}, { running: 0, workerLeaving() {} })
  const leaveThreads = threads.join(() => true)
  pool.threads = threads
  const restore = installWorkers()
  try {
    pool.fillMain(builtinPreview1())
    threads.fill("https://example.test/thread.js", {} as SharedGuestImages)
    await flushMicrotasks()
    const terminated = () => created.map((worker) => worker.terminated)
    expect(terminated()).toEqual([false, false])
    pool.stopOneIdle()
    expect(terminated()).toEqual([true, false])
    // The main spare has not exited, and the next request still reaches the thread spare.
    pool.stopOneIdle()
    expect(terminated()).toEqual([true, true])
  } finally {
    for (const worker of created) worker.completePhysicalExit()
    void leaveThreads()
    pool.dispose()
    restore()
  }
})

test("a request for a Worker slot tries again to stop spares that could not be stopped", async () => {
  const { locks, created, pool, installWorkers } = createPoolFixture()
  const threads = new ThreadWorkerPool(() => {}, { running: 0, workerLeaving() {} })
  const leaveThreads = threads.join(() => true)
  pool.threads = threads
  let refuses = true
  const restore = installWorkers(
    (id) =>
      new ControlledSpareWorker({
        locks,
        clientId: id,
        onTerminate: () => {
          if (refuses) throw new Error("terminate refused")
        },
      }),
  )
  try {
    pool.fillMain(builtinPreview1())
    threads.fill("https://example.test/thread.js", {} as SharedGuestImages)
    await flushMicrotasks()
    pool.stopOneIdle()
    pool.stopOneIdle()
    await flushMicrotasks()
    expect(created.map((worker) => worker.terminated)).toEqual([false, false])
    refuses = false
    pool.stopOneIdle()
    expect(created.map((worker) => worker.terminated)).toEqual([true, true])
  } finally {
    for (const worker of created) worker.completePhysicalExit()
    void leaveThreads()
    pool.dispose()
    restore()
  }
})

test("last-slot QuotaExceededError evicts main spare before thread spare, awaits macrotask release, and respects liveness", async () => {
  const { locks, created, pool, installWorkers } = createPoolFixture()
  const threadOwner = {} as SharedGuestImages
  const threadPool = new ThreadWorkerPool(() => {}, { running: 0, workerLeaving() {} })
  const leaveThread = threadPool.join(() => true)
  pool.threads = threadPool
  let liveSlots = 0
  const maxSlots = 2
  const restore = installWorkers((id) => {
    if (liveSlots >= maxSlots) throw quotaExceededError()
    liveSlots++
    const worker = new ControlledSpareWorker({ locks, clientId: id })
    worker.setPhysicalExitHook(() => {
      liveSlots--
    })
    return worker
  })
  const source = builtinPreview1()
  try {
    // Fill one clean main spare (slot 1) and one thread spare (slot 2).
    pool.fillMain(source)
    threadPool.fill("https://example.test/thread.js", threadOwner)
    await flushMicrotasks()
    expect(liveSlots).toBe(2)
    const mainSpare = created[0]!
    const threadSpare = created[1]!

    // Incompatible async demand hits QuotaExceededError and evicts clean main spare FIRST!
    let claimed: PreparedWorker | Worker | undefined
    const acquiring = pool.acquireFor("https://example.test/demand.js", {
      tryMainSpare: false,
      isAlive: () => true,
      claim: (worker) => {
        claimed = worker
        return worker
      },
    })
    expect(acquiring && "then" in acquiring).toBe(true)
    expect(mainSpare.terminated).toBe(true)
    // Thread spare was NOT touched because clean main spare took priority.
    expect(threadSpare.terminated).toBe(false)
    onLaterMacrotask(() => mainSpare.completePhysicalExit())
    await acquiring
    expect(claimed).toBeDefined()
    expect(created).toHaveLength(3)
    expect(threadSpare.terminated).toBe(false)

    // Now test post-wait liveness cancellation: fill another main spare after freeing demand slot.
    created[2]!.completePhysicalExit()
    pool.fillMain(source)
    await flushMicrotasks()
    expect(liveSlots).toBe(2)
    const secondMainSpare = created[3]!
    let alive = true
    let claimedAfterDead = false
    const cancelledAcquire = pool.acquireFor("https://example.test/cancelled.js", {
      tryMainSpare: false,
      isAlive: () => alive,
      claim: (worker) => {
        claimedAfterDead = true
        return worker
      },
    })
    expect(secondMainSpare.terminated).toBe(true)
    // Caller dies while awaiting main spare physical exit!
    alive = false
    onLaterMacrotask(() => secondMainSpare.completePhysicalExit())
    const result = await cancelledAcquire
    expect(result).toBeUndefined()
    expect(claimedAfterDead).toBe(false)
    // Zero retry Worker was constructed after liveness became false!
    expect(created).toHaveLength(4)

    // Clean up thread spare.
    onLaterMacrotask(() => threadSpare.completePhysicalExit())
    await leaveThread()
    pool.dispose()
    await pool.settled()
  } finally {
    for (const worker of created) worker.completePhysicalExit()
    pool.dispose()
    restore()
  }
})

test("firstSpawnGzip excludes threads/launch.ts and ThreadWorkerPool, and createRuntime creates zero preview1 Workers", async () => {
  const graph = await splitGraph(["runtime.ts"])
  const firstSpawnChunks = graph.flowChunks(["browser/process-broker.ts"])
  const modules = Array.from(firstSpawnChunks).flatMap((chunk) => graph.inputs(chunk))
  expect(
    modules.some((path) => path.endsWith("browser/process-broker/workers/spare-worker.ts")),
  ).toBe(true)
  expect(modules.some((path) => path.endsWith("browser/process-broker/threads/launch.ts"))).toBe(
    false,
  )
  expect(
    modules.some((path) => path.endsWith("browser/process-broker/threads/worker-pool.ts")),
  ).toBe(false)

  // Verify createRuntime() constructs zero preview1 Workers.
  const BaseWorker = globalThis.Worker
  const preview1WorkersCreated: Worker[] = []
  const restore = swapGlobalWorker(
    class extends BaseWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options)
        if (isPreview1WorkerOptions(options)) preview1WorkersCreated.push(this)
      }
    },
  )
  const runtime = createRuntime()
  try {
    await runtime.filesystem.ready()
    expect(preview1WorkersCreated).toEqual([])
  } finally {
    await runtime.dispose()
    restore()
  }
})

test("concurrent settleStopping waiters join a shared retry until physical exit proof and both reject if the shared retry fails", async () => {
  for (const secondFails of [false, true]) {
    const locks = new FakeLocks()
    const reported: unknown[] = []
    const slot = new SpareWorkerSlot({
      label: "main spare worker",
      preloadType: MAIN_PRELOAD,
      report: (error) => reported.push(error),
      allowBunClose: false,
      idleMs: IDLE_THREAD_WORKER_MS,
      clock: manualClock().clock,
      locks: () => locks,
    })

    let terminateCalls = 0
    const firstTerminate = Promise.withResolvers<void>()
    const retryFailure = new Error("persistent retry refusal")
    const fakeWorker = new ControlledSpareWorker({ locks, clientId: "concurrent-retry-1" })
    const originalTerminate = fakeWorker.terminate.bind(fakeWorker)
    fakeWorker.terminate = (() => {
      terminateCalls++
      if (terminateCalls === 1) return firstTerminate.promise
      if (secondFails) return Promise.reject(retryFailure)
      return originalTerminate()
    }) as Worker["terminate"]

    const restore = swapGlobalWorker(
      class {
        constructor() {
          return fakeWorker
        }
      } as unknown as typeof Worker,
    )
    try {
      const source = builtinPreview1()
      slot.fill(source)
      await flushMicrotasks()

      // Start an expiry/eviction stop whose first terminate() stays pending.
      slot.discard()
      expect(terminateCalls).toBe(1)
      expect(slot.hasPendingStop).toBe(true)

      let waiter1Settled = false
      let waiter2Settled = false
      const waiter1 = slot.settleStopping().finally(() => {
        waiter1Settled = true
      })
      const waiter2 = slot.settleStopping().finally(() => {
        waiter2Settled = true
      })
      await flushMicrotasks()
      expect(waiter1Settled).toBe(false)
      expect(waiter2Settled).toBe(false)

      // First termination rejects, triggering one shared retry across both waiters.
      firstTerminate.reject(new Error("transient first terminate refusal"))
      await flushMicrotasks()
      await flushMicrotasks()
      expect(terminateCalls).toBe(2)

      if (secondFails) {
        await expect(waiter1).rejects.toThrow("persistent retry refusal")
        await expect(waiter2).rejects.toThrow("persistent retry refusal")
        expect(terminateCalls).toBe(2)
        expect(slot.hasRetryableStop).toBe(true)
        continue
      }

      // Neither waiter may resolve while physical exit proof is still withheld.
      expect(slot.hasPendingStop).toBe(true)
      expect(waiter1Settled).toBe(false)
      expect(waiter2Settled).toBe(false)

      onLaterMacrotask(() => fakeWorker.completePhysicalExit())
      await Promise.all([waiter1, waiter2])
      expect(waiter1Settled).toBe(true)
      expect(waiter2Settled).toBe(true)
      expect(slot.hasPendingStop).toBe(false)
      expect(terminateCalls).toBe(2)
      expect(reported).toHaveLength(1)
    } finally {
      fakeWorker.completePhysicalExit()
      slot.dispose()
      restore()
    }
  }
})

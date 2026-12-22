import { afterEach, expect, spyOn, test } from "bun:test"
import { bootEpochNs } from "../core/control/boot-clock.js"
import { IDLE_THREAD_WORKER_MS } from "../core/control/thread-limits.js"
import { CompanionModuleCache } from "../interrupt/companion-store.js"
import { CapturedMemoryKind } from "../browser/worker/contracts.js"
import { declareThreadModule } from "../memory/declarations.js"
import { defaultSharedMemoryPlatform } from "../memory/platform.js"
import { pages, SharedMemoryLedger } from "../memory/reservations.js"
import { ProcessIdentityAllocator } from "../proc/identity.js"
import { RestoreStep } from "../proc/owner/message-types.js"
import type { RestoreControlMessage, RestorePayload } from "../proc/owner/service-messages.js"
import { PipePublicationRegistry } from "../proc/pipes.js"
import { ExecutableRegistry } from "../proc/registry.js"
import { ProcessTable } from "../proc/table.js"
import { WorkerProcessBroker } from "../proc/worker-broker.js"
import { createWorkerProcessTransport } from "../proc/worker-client.js"
import { WorkerPipeBroker } from "../proc/worker-pipes.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { preview1Launch } from "../programs/preview1.js"
import { CommandScopes } from "../browser/process-broker/command-scopes.js"
import {
  RestoreLauncher,
  type RestoreLaunch,
} from "../browser/process-broker/continuation/launch.js"
import type { ImageHost, RuntimeChild } from "../browser/process-broker/image-records.js"
import { PipeReturns } from "../browser/process-broker/pipes/returns.js"
import { ProcessImages } from "../browser/process-broker/process-images.js"
import { ProcessOwnerHost } from "../browser/process-broker/process-owner.js"
import type { RootDirectories } from "../browser/process-broker/root-directories.js"
import type { SenderAdmission } from "../browser/process-broker/sender-admission.js"
import type { SpawnReceipts } from "../browser/process-broker/spawn-receipts.js"
import { TerminalOutputs } from "../browser/process-broker/terminal-outputs.js"
import {
  AttachmentName,
  ThreadAttachmentEpoch,
  ownerAttachment,
} from "../browser/process-broker/threads/attachments.js"
import {
  createThreadImages,
  type ThreadLaunchHost,
} from "../browser/process-broker/threads/launch.js"
import {
  isMainSpareEligible,
  MainImageLauncher,
} from "../browser/process-broker/threads/main-launch.js"
import { idleRoom } from "../browser/process-broker/threads/memory-room.js"
import { ThreadParkManager } from "../browser/process-broker/threads/park.js"
import {
  createSharedGuest,
  SharedMemoryHost,
} from "../browser/process-broker/threads/shared-memory.js"
import { ReadyWorkerPool } from "../browser/process-broker/worker-pool.js"
import { ExecReservations } from "../browser/process-broker/exec/reservations.js"
import { WorkerAdmissions } from "../browser/process-broker/worker-plan.js"
import { SocketLaneManager } from "../browser/process-broker/socket-lanes.js"
import { createNotificationBridge } from "../browser/notification-relay.js"
import { RuntimeService, serviceWorkerSource } from "../browser/worker/source.js"
import { createRuntimeWith } from "../runtime.js"
import { OpfsIoHost } from "../vfs/diskfs/opfs-io-host.js"
import { OpfsMessage } from "../vfs/diskfs/opfs-messages.js"
import { preparedContinuations } from "../core/wasi/preview1-abi-summary.js"
import { FakeLocks } from "../../../tools/waffle-sim/origin/locks.ts"
import {
  recordEmptyContinuationImage,
  seedEmptyArenaBuffer,
} from "./fixtures/continuation-owner.js"
import {
  ControlledSpareWorker,
  flushMicrotasks,
  onLaterMacrotask,
  quotaExceededError,
  RuntimeQuotaHarness,
} from "./fixtures/main-spare-harness.js"
import { manualClock } from "./fixtures/manual-clock.js"
import { TestOpfsWorker } from "./fixtures/opfs-worker.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js"
import {
  InProcessOwnerWorker,
  noDescriptors,
  pipeFreeOwnerHost,
  portedFilesystem,
} from "./owner-page-helpers.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"
import { guestModule, spawnImport } from "./threads-guest-module.js"
import { until } from "./threads-runtime-regression-controls.js"
import { createTestVfsIdentity } from "./vfs-test-fs.js"

useGlobalWorkerRestore(afterEach)

const EXIT_ZERO_WAT = `(module
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1 2)
  (func (export "_start") (call $exit (i32.const 0))))`

const EXEC_REQUEST = JSON.stringify({
  executable: "/bin/target",
  argv: ["/bin/target"],
  env: {},
  cwd: "/",
  fds: [],
})

const EXEC_SELF_WAT = `(module
  (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
  (memory (export "memory") 1 2)
  (data (i32.const 64) "${EXEC_REQUEST.replaceAll('"', "\\22")}")
  (func (export "_start")
    (drop (call $exec (i32.const 64) (i32.const ${EXEC_REQUEST.length})))
    unreachable))`

const PRIVATE_MODULE_BYTES = await compileWat("main-spare-exit0.wat", EXIT_ZERO_WAT)
const EXEC_CALLER_BYTES = await compileWat("main-spare-exec.wat", EXEC_SELF_WAT)
const SHARED_MODULE_BYTES = guestModule({ imports: [spawnImport], initial: [] })
const NOTIFICATION_URL = new URL("../browser/notification-worker.ts", import.meta.url)

function createQuotaRuntime() {
  const harness = new RuntimeQuotaHarness()
  const { clock, advance } = manualClock()
  const restore = harness.install()
  const runtime = createRuntimeWith(
    { filesystem: { storage: "memory" } },
    {
      mainSpareClock: clock,
      mainSpareLocks: () => harness.locks as unknown as LockManager,
    },
  )
  return { harness, clock, advance, restore, runtime }
}

function createRevocableTestFs(ports: MessagePort[]) {
  const holds = new Map<number, { release(): void }>()
  const base = portedFilesystem(ports)
  return {
    ...base,
    connect(identity: Parameters<typeof base.connect>[0], parkHold?: { release(): void }) {
      if (parkHold) holds.set(identity.contextKey, parkHold)
      return base.connect(identity)
    },
    revoke(identity: Parameters<typeof base.revoke>[0]) {
      base.revoke(identity)
      holds.get(identity.contextKey)?.release()
      holds.delete(identity.contextKey)
    },
  }
}

function createRestoredTransport(identities: ProcessIdentityAllocator, job: number) {
  const transport = createWorkerProcessTransport({
    pid: identities.pid(),
    job,
    identity: identities.buffer,
  })
  const filesystem = createTestVfsIdentity()
  transport.data = { filesystem, pipeRegistry: new PipePublicationRegistry().handle() }
  return { transport, filesystem }
}

function builtinPreview1() {
  return serviceWorkerSource(RuntimeService.Preview1, undefined)
}

async function installBasicPrograms(
  runtime: ReturnType<typeof createRuntimeWith>,
  extras: readonly { readonly path: string; readonly bytes: Uint8Array }[] = [],
) {
  const basePrograms: { readonly path: string; readonly source: () => Promise<Uint8Array> }[] = [
    { path: "/bin/noop", source: async () => PRIVATE_MODULE_BYTES },
    { path: "/bin/shared", source: async () => SHARED_MODULE_BYTES },
  ]
  const extraPrograms = extras.map((extra) => ({
    path: extra.path,
    source: async () => extra.bytes,
  }))
  await installPrograms(runtime, [
    defineProgramPackage({
      name: "spare-runtime",
      programs: basePrograms.concat(extraPrograms),
    }),
  ])
}

test(
  "clean built-in main spare refills after bootstrap post, serves the next command, expires after 30 s, and settles at dispose without threads",
  async () => {
    const harness = new RuntimeQuotaHarness()
    const { clock, advance } = manualClock()
    const restore = harness.install()
    const runtime = createRuntimeWith(
      { filesystem: { storage: "memory" } },
      {
        mainSpareClock: clock,
        mainSpareLocks: () => harness.locks as unknown as LockManager,
      },
    )
    try {
      await installBasicPrograms(runtime)
      // createRuntime() creates zero preview1 Workers.
      expect(harness.countedWorkers("waffle-preview1")).toHaveLength(0)

      // Command 1 overlaps cold spare #1 during adoption, consumes it, and refills standing spare #2.
      const first = await runtime.run("/bin/noop")
      expect(first.exit?.code).toBe(0)
      await until(() => harness.spares().some((entry) => !entry.terminated))
      expect(harness.countedWorkers("waffle-preview1")).toHaveLength(2)
      const firstStandingSpare = harness.spares().find((entry) => !entry.terminated)!
      expect(firstStandingSpare.terminated).toBe(false)

      // Command 2 takes the standing clean spare directly, then refills spare #3 after bootstrap post.
      const second = await runtime.run("/bin/noop")
      expect(second.exit?.code).toBe(0)
      await until(() =>
        harness.spares().some((entry) => !entry.terminated && entry !== firstStandingSpare),
      )
      expect(harness.countedWorkers("waffle-preview1")).toHaveLength(3)
      // Standing spare ran command 2's bootstrap and terminated on command 2 exit.
      expect(firstStandingSpare.posted.length).toBeGreaterThanOrEqual(2)
      expect(firstStandingSpare.terminated).toBe(true)

      // Unused command 2 spare expires cleanly after 30 s.
      const secondStandingSpare = harness.spares().find((entry) => !entry.terminated)!
      expect(secondStandingSpare.terminated).toBe(false)
      advance(IDLE_THREAD_WORKER_MS - 1)
      expect(secondStandingSpare.terminated).toBe(false)
      advance(1)
      expect(secondStandingSpare.terminated).toBe(true)
      await until(() => secondStandingSpare.exited)

      // Command 3 refills a standing spare, then dispose() without threads awaits its withheld exit proof.
      const third = await runtime.run("/bin/noop")
      expect(third.exit?.code).toBe(0)
      await until(() => harness.spares().some((entry) => !entry.terminated))
      const thirdStandingSpare = harness.spares().find((entry) => !entry.terminated)!
      harness.holdTerminatedSpares = true
      let disposed = false
      const disposing = runtime.dispose().then(() => {
        disposed = true
      })
      await until(() => thirdStandingSpare.terminated)
      await flushMicrotasks()
      expect(disposed).toBe(false)
      onLaterMacrotask(() => thirdStandingSpare.completePhysicalExit())
      await disposing
      expect(disposed).toBe(true)
    } finally {
      harness.releaseAllHeldExits()
      await runtime.dispose().catch(() => {})
      restore()
    }
  },
  SUBPROCESS_TEST_MS,
)

test(
  "custom workers.preview1, shared-memory, graphics, and memoryGroup launches never speculate or take main spares",
  async () => {
    // 1. Custom workers.preview1 factory is excluded.
    const customHarness = new RuntimeQuotaHarness()
    const restoreCustom = customHarness.install()
    const preview1Url = new URL("../browser/preview1-worker.ts", import.meta.url)
    const customRuntime = createRuntimeWith(
      {
        filesystem: { storage: "memory" },
        workers: {
          preview1: () => new Worker(preview1Url, { type: "module", name: "waffle-preview1" }),
        },
      },
      { mainSpareLocks: () => customHarness.locks as unknown as LockManager },
    )
    try {
      await installBasicPrograms(customRuntime)
      expect((await customRuntime.run("/bin/noop")).exit?.code).toBe(0)
      expect(customHarness.spares()).toHaveLength(0)
    } finally {
      await customRuntime.dispose()
      restoreCustom()
    }

    // 2. Shared-memory launch never keeps or refills a clean main spare, and once compiled
    //    never speculates a cold spare either.
    const sharedHarness = new RuntimeQuotaHarness()
    const restoreShared = sharedHarness.install()
    const sharedRuntime = createRuntimeWith(
      { filesystem: { storage: "memory" } },
      { mainSpareLocks: () => sharedHarness.locks as unknown as LockManager },
    )
    try {
      await installBasicPrograms(sharedRuntime)
      expect((await sharedRuntime.run("/bin/shared")).exit?.code).toBe(0)
      expect(sharedHarness.spares().filter((entry) => !entry.terminated)).toHaveLength(0)
      const sparesAfterFirst = sharedHarness.spares().length
      expect((await sharedRuntime.run("/bin/shared")).exit?.code).toBe(0)
      expect(sharedHarness.spares()).toHaveLength(sparesAfterFirst)
    } finally {
      await sharedRuntime.dispose()
      restoreShared()
    }

    // 3. Graphics and memoryGroup exclusions on eligibility predicate.
    const builtin = builtinPreview1()
    const baseOptions = {
      [preview1Launch]: true as const,
      worker: builtin,
      request: {
        module: new WebAssembly.Module(PRIVATE_MODULE_BYTES),
        args: [],
        env: {},
        interruptible: false,
      },
    }
    expect(isMainSpareEligible(baseOptions, undefined, undefined, true)).toBe(true)
    expect(
      isMainSpareEligible({ ...baseOptions, memoryGroup: "new" }, undefined, undefined, true),
    ).toBe(false)
    expect(
      isMainSpareEligible({ ...baseOptions, graphics: {} as never }, undefined, undefined, true),
    ).toBe(false)
    expect(isMainSpareEligible(baseOptions, {}, undefined, true)).toBe(false)
    expect(isMainSpareEligible(baseOptions, undefined, {}, true)).toBe(false)
    expect(isMainSpareEligible(baseOptions, undefined, undefined, false)).toBe(false)
  },
  SUBPROCESS_TEST_MS,
)

test(
  "R3 Test A: private launch during in-progress spare expiry and shared-memory launch with standing spare pre-clear via launchRoom before installImage",
  async () => {
    const harness = new RuntimeQuotaHarness()
    const { clock, advance } = manualClock()
    const restore = harness.install()
    const runtime = createRuntimeWith(
      { filesystem: { storage: "memory" } },
      {
        mainSpareClock: clock,
        mainSpareLocks: () => harness.locks as unknown as LockManager,
      },
    )
    const prepareSpy = spyOn(MainImageLauncher.prototype, "prepare")
    const evictSpy = spyOn(ReadyWorkerPool.prototype, "evictAndSettleMainSpareRoom")
    try {
      await installBasicPrograms(runtime)

      // Warm up a standing spare via command 1.
      expect((await runtime.run("/bin/noop")).exit?.code).toBe(0)
      await until(() => harness.spares().some((entry) => !entry.terminated))
      const expiringSpare = harness.spares().find((entry) => !entry.terminated)!
      await flushMicrotasks()

      // Part 1: Private launch during an in-progress spare expiry with slot release withheld.
      harness.holdTerminatedSpares = true
      advance(IDLE_THREAD_WORKER_MS)
      expect(expiringSpare.terminated).toBe(true)
      expect(expiringSpare.exited).toBe(false)

      // Demand alone for a command needs 2 slots (1 notification relay + 1 preview1 Worker).
      // While expiringSpare still occupies 1 slot, cap at 2 so skipping pre-clear would hit QuotaExceededError!
      expect(harness.liveCountedSlots).toBe(1)
      harness.slotCap = 2
      const preparesBeforeExpiryLaunch = prepareSpy.mock.calls.length
      const evictsBeforeExpiryLaunch = evictSpy.mock.calls.length
      const privateDuringExpiry = runtime.run("/bin/noop")

      // Wait deterministically until launchOwnedWorker enters pre-clear room wait.
      await until(() => evictSpy.mock.calls.length > evictsBeforeExpiryLaunch)
      await flushMicrotasks()
      expect(prepareSpy.mock.calls.length).toBe(preparesBeforeExpiryLaunch)
      expect(harness.quotaErrors).toEqual([])

      // Release expiring spare's physical exit on a later macrotask (freeing its slot).
      harness.holdTerminatedSpares = false
      onLaterMacrotask(() => expiringSpare.completePhysicalExit())
      const privateResult = await privateDuringExpiry
      expect(privateResult.exit?.code).toBe(0)
      // prepare()/installImage() ran exactly once (no duplicate child, no premature abortChildStartup).
      expect(prepareSpy.mock.calls.length).toBe(preparesBeforeExpiryLaunch + 1)
      // Speculative refill after Command 2's bootstrap quietly hit the 2-slot cap without failing Command 2.
      harness.quotaErrors.length = 0

      // Part 2: Shared-memory main launch with a standing spare while withholding slot release.
      harness.slotCap = Number.POSITIVE_INFINITY
      expect((await runtime.run("/bin/noop")).exit?.code).toBe(0)
      await until(() => harness.spares().some((entry) => !entry.terminated))
      const standingSpare = harness.spares().find((entry) => !entry.terminated)!
      expect(standingSpare.terminated).toBe(false)
      await flushMicrotasks()
      const sparesBeforeShared = harness.spares().length

      harness.holdTerminatedSpares = true
      expect(harness.liveCountedSlots).toBe(1)
      harness.slotCap = 2
      const preparesBeforeShared = prepareSpy.mock.calls.length
      const evictsBeforeShared = evictSpy.mock.calls.length
      const sharedLaunch = runtime.run("/bin/shared")

      // Standing spare is evicted and enters pre-clear before prepare()/installImage().
      await until(() => standingSpare.terminated && evictSpy.mock.calls.length > evictsBeforeShared)
      await flushMicrotasks()
      expect(prepareSpy.mock.calls.length).toBe(preparesBeforeShared)
      expect(harness.quotaErrors).toEqual([])

      // Release standing spare's physical exit on a later macrotask.
      harness.holdTerminatedSpares = false
      onLaterMacrotask(() => standingSpare.completePhysicalExit())
      const sharedResult = await sharedLaunch
      expect(sharedResult.exit?.code).toBe(0)
      expect(prepareSpy.mock.calls.length).toBe(preparesBeforeShared + 1)
      // Shared-memory launch did NOT refill a clean spare.
      expect(harness.spares()).toHaveLength(sparesBeforeShared)
    } finally {
      evictSpy.mockRestore()
      prepareSpy.mockRestore()
      harness.releaseAllHeldExits()
      await runtime.dispose().catch(() => {})
      restore()
    }
  },
  SUBPROCESS_TEST_MS,
)

test(
  "R3 Test B: threaded restore needing a fresh notification relay after previous relay stopped pre-clears standing spare before prepareRestore",
  async () => {
    const locks = new FakeLocks()
    const createdSpares: ControlledSpareWorker[] = []
    let liveSlots = 0
    let slotCap = Number.POSITIVE_INFINITY
    let relayCreations = 0
    let spareId = 1

    const BaseWorker = globalThis.Worker
    const restoreWorker = swapGlobalWorker(
      class {
        constructor(_url: string | URL, _opts?: WorkerOptions) {
          if (liveSlots >= slotCap) throw quotaExceededError("spare/relay quota")
          liveSlots++
          const controlled = new ControlledSpareWorker({
            locks,
            clientId: `r3b-spare-${spareId++}`,
          })
          controlled.setPhysicalExitHook(() => {
            liveSlots--
          })
          createdSpares.push(controlled)
          return controlled.asWorker()
        }
      },
    )

    const notificationFactory = (): Worker => {
      if (liveSlots >= slotCap) throw quotaExceededError("notification relay quota")
      liveSlots++
      relayCreations++
      const real = new BaseWorker(NOTIFICATION_URL, { type: "module", name: "waffle-notify" })
      const origTerminate = real.terminate.bind(real)
      let freed = false
      real.terminate = () => {
        if (!freed) {
          freed = true
          liveSlots = Math.max(0, liveSlots - 1)
        }
        return origTerminate()
      }
      return real
    }

    const platform = defaultSharedMemoryPlatform
    const ledger = new SharedMemoryLedger(platform)
    const reservations = ledger.openRuntime(platform)
    const identities = new ProcessIdentityAllocator()
    const table = new ProcessTable(identities)
    const registry = new ExecutableRegistry()
    const ports: MessagePort[] = []
    const filesystem = createRevocableTestFs(ports)
    const ownerWorker = new InProcessOwnerWorker()
    const ownerHost = new ProcessOwnerHost({
      bootEpochNs: bootEpochNs(),
      ...pipeFreeOwnerHost,
      worker: () => ownerWorker as unknown as Worker,
      allocate: (length) => new SharedArrayBuffer(length),
      allocateGrowable: (initial, maximum) =>
        new SharedArrayBuffer(initial, { maxByteLength: maximum }),
      launch() {},
      fault() {},
    })
    const workers = new ReadyWorkerPool({
      mainSpareLocks: () => locks as unknown as LockManager,
    })
    const sharedGuests = new SharedMemoryHost(reservations, () => {}, {
      set: setTimeout,
      clear: clearTimeout,
    })
    const terminalOutputs = new TerminalOutputs(
      { table },
      () => false,
      () => {},
    )
    const pipes = new WorkerPipeBroker({
      allocateShared: (length) => new SharedArrayBuffer(length),
    })
    const transport = new WorkerProcessBroker({
      supervisor: () => Promise.reject(new Error("unused")),
      codec: noDescriptors,
    })

    const imageHost: Partial<ImageHost> = {
      suspended: () => false,
      processOwnerImage: (t, fs, extra) =>
        ownerHost.registerImage(rootKey, t, fs, undefined, undefined, extra),
      retireProcessOwnerImage: (key) => ownerHost.retireImage(key),
      processOwnerImageStopSettled: (key) => ownerHost.imageStopSettled(key),
      processOwnerImageStopped: (key, proven) => ownerHost.imageStopped(key, proven),
      processOwnerImageDrain: (key, fenced, runs) => ownerHost.imageDrain(key, fenced, runs),
      report() {},
    }
    const companions = new CompanionModuleCache({ reservations })
    const images = new ProcessImages(
      {
        table,
        filesystem,
        registry,
        reservations,
        notificationWorker: notificationFactory,
      },
      {
        bootEpochNs: bootEpochNs(),
        transport,
        workers,
        pipes,
        pipeReturns: new PipeReturns(),
        rootDirectories: {} as RootDirectories,
        sharedGuests,
        companions,
        terminalOutputs,
        admission: {} as SenderAdmission,
        commands: new CommandScopes(),
        signals: { registerPark: () => () => {} },
        hostIdentity: null,
      },
      imageHost as ImageHost,
    )

    const job = identities.job()
    const { transport: rootTransport, filesystem: rootFs } = createRestoredTransport(
      identities,
      job,
    )
    const rootKey = ownerHost.registerRoot(rootTransport, rootFs)
    ownerHost.registerImage(rootKey, rootTransport, rootFs)
    const { transport: childTransport, filesystem: childFs } = createRestoredTransport(
      identities,
      job,
    )

    const threadedModule = new WebAssembly.Module(SHARED_MODULE_BYTES)
    declareThreadModule(threadedModule, {
      initialPages: pages(1),
      actualMaximumPages: pages(2),
      sourceMaximumPages: pages(2),
      initializerGuard: { address: 0, complete: 1 },
    })
    preparedContinuations.add(threadedModule)

    try {
      // Step 1: Start and stop a previous notification relay so relays map is empty.
      const prevBridge = createNotificationBridge(notificationFactory)
      expect(relayCreations).toBe(1)
      await prevBridge.dispose()
      expect(liveSlots).toBe(0)

      // Step 2: Fill one standing clean built-in main spare (takes the 1 and only slot!).
      workers.fillMain(builtinPreview1())
      await flushMicrotasks()
      expect(createdSpares).toHaveLength(1)
      const spare = createdSpares[0]!
      expect(liveSlots).toBe(1)
      slotCap = 1

      // Step 3: Build a threaded restore whose backing tracks exact copy/alias/settlement counts.
      let copies = 0
      let prepares = 0
      let abandons = 0
      const childShared = createSharedGuest(sharedGuests, childTransport, {
        initialPages: pages(1),
        actualMaximumPages: pages(2),
        sourceMaximumPages: pages(2),
        threaded: true,
      })
      recordEmptyContinuationImage(threadedModule, "main-spare-threaded")
      const copiedArena = new ArrayBuffer(65536)
      seedEmptyArenaBuffer(copiedArena, childTransport.generation, 64)
      const aliasTransferSpy = spyOn(childShared.alias, "transfer")
      const aliasStopSpy = spyOn(childShared.alias, "stop")
      const parentChild = {
        context: { module: threadedModule, request: { executable: "/bin/shared" }, job },
        continuation: {
          [preview1Launch]: true,
          worker: builtinPreview1(),
          request: { module: threadedModule, interruptible: true },
        },
      } as unknown as RestoreLaunch["parent"]

      const sent: RestoreControlMessage[] = []
      const prepareSpy = spyOn(images, "prepareRestore")
      const launcher = new RestoreLauncher({
        images: {
          restoreParent: () => parentChild,
          reserveRestore: () => ({
            shared: childShared,
            guard: { address: 0, complete: 1 },
            copy() {
              copies++
            },
            inspectCopied: <T>(visitor: (bytes: Uint8Array) => T): T =>
              visitor(new Uint8Array(copiedArena)),
            abandon() {
              abandons++
              return Promise.resolve()
            },
          }),
          prepareRestore: (launch) => {
            prepares++
            return images.prepareRestore(launch)
          },
        },
        receipts: {
          prepareRestore: async () =>
            ({
              transport: childTransport,
              egress: undefined,
              rollback: async () => {},
            }) as unknown as Awaited<ReturnType<SpawnReceipts["prepareRestore"]>>,
        },
        companions,
        disposed: () => false,
        canTakeMainSpare: () => false,
        hasReclaimableMainSpare: () => workers.hasReclaimableMainSpare(),
        evictAndSettleMainSpare: () => workers.evictAndSettleMainSpare(),
        send: (event) => sent.push(event),
        report: (error) => {
          throw error
        },
      })

      const attempt = {
        root: rootKey,
        rootPid: rootTransport.pid,
        parentPid: rootTransport.pid,
        pid: childTransport.pid,
        sourceImage: 1,
        generation: childTransport.generation,
        id: 42,
        contextKey: childFs.contextKey,
        attachment: false,
        threaded: { task: 1, entry: { tid: 2, startArg: 0 } },
      }

      void launcher.receive({ kind: RestoreStep.BEGIN, attempt })
      void launcher.receive({ kind: RestoreStep.COPY, attempt })
      expect(copies).toBe(1)

      // Trigger PREPARE while standing spare occupies the sole slot!
      void launcher.receive({ kind: RestoreStep.PREPARE, attempt, payload: {} as RestorePayload })
      await until(() => spare.terminated)
      // prepareRestore() MUST wait until spare's physical exit proof releases the slot!
      await flushMicrotasks()
      expect(prepares).toBe(0)
      expect(relayCreations).toBe(1)

      // Complete spare's physical exit on a later macrotask -> fresh SharedRelay succeeds!
      onLaterMacrotask(() => spare.completePhysicalExit())
      await until(() => prepares === 1 && relayCreations === 2)
      expect(copies).toBe(1)
      expect(prepares).toBe(1)
      expect(abandons).toBe(0)
      expect(aliasTransferSpy).toHaveBeenCalledTimes(0)
      expect(sent.some((event) => event.kind === RestoreStep.FAILED)).toBe(false)

      // Drive full restore publication with exact demand capacity (1 relay + 1 restored Worker).
      slotCap = 2
      void launcher.receive({ kind: RestoreStep.RESTORE, attempt })
      launcher.captured(attempt.sourceImage, {
        id: attempt.id,
        arena: 0,
        top: 0,
        topChunk: 0,
        generation: childTransport.generation,
        rooted: false,
      })
      await until(
        () => createdSpares.length === 2 && createdSpares[1]!.posted.length > 0,
        "restore publication",
      )
      const restoredWorker = createdSpares[1]!
      const bootstrap = restoredWorker.posted.find(
        (
          message,
        ): message is {
          readonly sharedMemory?: WebAssembly.Memory
          readonly threaded?: boolean
        } => typeof message === "object" && message !== null && "sharedMemory" in message,
      )
      expect(copies).toBe(1)
      expect(aliasTransferSpy).toHaveBeenCalledTimes(1)
      expect(bootstrap?.sharedMemory).toBeInstanceOf(WebAssembly.Memory)
      expect(bootstrap?.sharedMemory).toBe(childShared.memory)
      expect(bootstrap?.threaded).toBe(true)
      expect(abandons).toBe(0)
      expect(sent.some((event) => event.kind === RestoreStep.FAILED)).toBe(false)

      // Final rollback settles the restored alias and releases the attempt cleanly once.
      const disposing = launcher.dispose()
      await until(() => restoredWorker.terminated, "restored worker terminate")
      onLaterMacrotask(() => restoredWorker.completePhysicalExit())
      await disposing
      await childShared.retiring
      expect(prepareSpy).toHaveBeenCalledTimes(1)
      expect(aliasTransferSpy).toHaveBeenCalledTimes(1)
      expect(aliasStopSpy).toHaveBeenCalledTimes(1)
      expect(sent.filter((event) => event.kind === RestoreStep.RELEASED)).toHaveLength(1)
      expect(sent.find((event) => event.kind === RestoreStep.RELEASED)).toMatchObject({ ok: true })
    } finally {
      for (const spare of createdSpares) spare.completePhysicalExit()
      workers.dispose()
      ownerHost.dispose()
      for (const port of ports) port.close()
      reservations.dispose()
      restoreWorker()
    }
  },
  SUBPROCESS_TEST_MS,
)

test(
  "hidden restore parent retirement and disposal while evicted slot is withheld constructs zero Workers and joins cleanly",
  async () => {
    const locks = new FakeLocks()
    const createdSpares: ControlledSpareWorker[] = []
    let liveSlots = 0
    const slotCap = 1
    let nextId = 1
    const restoreWorker = swapGlobalWorker(
      class {
        constructor(_url: string | URL, _opts?: WorkerOptions) {
          if (liveSlots >= slotCap) throw quotaExceededError()
          liveSlots++
          const controlled = new ControlledSpareWorker({
            locks,
            clientId: `restore-cancel-${nextId++}`,
          })
          controlled.setPhysicalExitHook(() => {
            liveSlots--
          })
          createdSpares.push(controlled)
          return controlled.asWorker()
        }
      },
    )

    const workers = new ReadyWorkerPool({
      mainSpareLocks: () => locks as unknown as LockManager,
    })
    const restoreReservations = new SharedMemoryLedger(defaultSharedMemoryPlatform).openRuntime(
      defaultSharedMemoryPlatform,
    )
    try {
      // Fill standing clean main spare taking the sole slot.
      workers.fillMain(builtinPreview1())
      await flushMicrotasks()
      const spare = createdSpares[0]!
      expect(liveSlots).toBe(1)

      let prepareRestoreCalls = 0
      let abortCalls = 0
      let rollbackCalls = 0
      const sent: RestoreControlMessage[] = []
      const companions = new CompanionModuleCache({ reservations: restoreReservations })
      const launcher = new RestoreLauncher({
        images: {
          restoreParent: () => ({ context: { request: { executable: "/bin/noop" } } }) as never,
          reserveRestore: () => {
            throw new Error("unused")
          },
          prepareRestore: () => {
            prepareRestoreCalls++
            return {
              main: {} as never,
              control: new SharedArrayBuffer(4),
              construct: () => {},
              post: () => {},
              abort: async () => {
                abortCalls++
              },
              adopt: () => ({ terminate() {} }),
            }
          },
        },
        receipts: {
          prepareRestore: async () =>
            ({
              transport: {} as never,
              egress: undefined,
              rollback: async () => {
                rollbackCalls++
              },
            }) as never,
        },
        companions,
        disposed: () => workers.isDisposed,
        canTakeMainSpare: () => false,
        hasReclaimableMainSpare: () => workers.hasReclaimableMainSpare(),
        evictAndSettleMainSpare: () => workers.evictAndSettleMainSpare(),
        send: (event) => sent.push(event),
        report: (error) => {
          throw error
        },
      })

      const attempt = {
        root: 1,
        rootPid: 1,
        parentPid: 1,
        pid: 2,
        sourceImage: 1,
        generation: 1,
        id: 1,
        contextKey: 1,
        attachment: false,
      }
      void launcher.receive({ kind: RestoreStep.BEGIN, attempt })
      void launcher.receive({ kind: RestoreStep.PREPARE, attempt, payload: {} as RestorePayload })
      await until(() => spare.terminated)
      // Parent retires / rolls back while spare's physical exit proof is still withheld!
      const rollingBack = launcher.receive({
        kind: RestoreStep.ROLLBACK,
        attempt,
        message: "parent exited",
        observedFailure: false,
      })
      await flushMicrotasks()
      expect(prepareRestoreCalls).toBe(0)

      // Release spare's exit proof on a later macrotask -> rollback completes with zero prepareRestore!
      onLaterMacrotask(() => spare.completePhysicalExit())
      await rollingBack
      expect(prepareRestoreCalls).toBe(0)
      expect(abortCalls).toBe(0)
      expect(rollbackCalls).toBe(1)
      expect(createdSpares).toHaveLength(1)
      expect(sent.find((event) => event.kind === RestoreStep.RELEASED)).toMatchObject({ ok: true })

      // Part 2: In-flight launch() acquisition cancelled by launcher.dispose() joins before worker.abort().
      workers.fillMain(builtinPreview1())
      await flushMicrotasks()
      const spare2 = createdSpares[1]!
      const abortOrder: string[] = []
      let constructResolved = false
      const noopModule = new WebAssembly.Module(SHARED_MODULE_BYTES)
      recordEmptyContinuationImage(noopModule, "main-spare-noop")
      const emptyArena = new ArrayBuffer(65536)
      const { firstChunk, top } = seedEmptyArenaBuffer(emptyArena, 1, 64)
      const launcher2 = new RestoreLauncher({
        images: {
          restoreParent: () =>
            ({ context: { module: noopModule, request: { executable: "/bin/noop" } } }) as never,
          reserveRestore: () => {
            throw new Error("unused")
          },
          prepareRestore: () => ({
            main: {} as never,
            control: new SharedArrayBuffer(4),
            construct: (isAlive) => {
              const acquired = workers.acquireFor("https://example.test/child.js", {
                tryMainSpare: false,
                isAlive: isAlive ?? (() => true),
                claim: () => {
                  abortOrder.push("claimed-unexpectedly")
                },
              })
              if (acquired && "then" in acquired) {
                return acquired.then(() => {
                  constructResolved = true
                  abortOrder.push("acquire-settled")
                })
              }
            },
            post: () => {
              abortOrder.push("post-unexpectedly")
            },
            abort: async () => {
              abortOrder.push("worker-abort")
            },
            adopt: () => ({ terminate() {} }),
          }),
        },
        receipts: {
          prepareRestore: async () =>
            ({ transport: {} as never, egress: undefined, rollback: async () => {} }) as never,
        },
        companions,
        disposed: () => workers.isDisposed,
        canTakeMainSpare: () => true,
        hasReclaimableMainSpare: () => false,
        send: () => {},
        report: (error) => {
          throw error
        },
      })

      const attempt2 = { ...attempt, id: 2 }
      void launcher2.receive({ kind: RestoreStep.BEGIN, attempt: attempt2 })
      void launcher2.receive({
        kind: RestoreStep.PREPARE,
        attempt: attempt2,
        payload: {} as RestorePayload,
      })
      await flushMicrotasks()
      void launcher2.receive({ kind: RestoreStep.RESTORE, attempt: attempt2 })
      launcher2.captured(1, {
        id: 2,
        arena: 0,
        top,
        topChunk: firstChunk,
        generation: 1,
        rooted: false,
        memory: {
          kind: CapturedMemoryKind.DENSE,
          totalBytes: emptyArena.byteLength,
          data: emptyArena,
        },
      })
      await until(() => spare2.terminated)

      // Dispose runtime while launch() is awaiting spare2 exit!
      workers.dispose()
      const disposing = launcher2.dispose()
      await flushMicrotasks()
      expect(constructResolved).toBe(false)
      onLaterMacrotask(() => spare2.completePhysicalExit())
      await disposing
      // In-flight acquisition settled STRICTLY before worker.abort(), and zero new Worker was created!
      expect(abortOrder).toEqual(["acquire-settled", "worker-abort"])
      expect(createdSpares).toHaveLength(2)
    } finally {
      for (const spare of createdSpares) spare.completePhysicalExit()
      restoreReservations.dispose()
      workers.dispose()
      restoreWorker()
    }
  },
  SUBPROCESS_TEST_MS,
)

test(
  "queued secondary thread whose ThreadAttachmentEpoch retires during spare eviction constructs zero retry Workers and leaves no stray alias",
  async () => {
    const locks = new FakeLocks()
    const created: ControlledSpareWorker[] = []
    let liveSlots = 0
    const slotCap = 1
    let nextId = 1
    const restoreWorker = swapGlobalWorker(
      class {
        constructor(_url: string | URL, _opts?: WorkerOptions) {
          if (liveSlots >= slotCap) throw quotaExceededError()
          liveSlots++
          const controlled = new ControlledSpareWorker({
            locks,
            clientId: `thread-evict-${nextId++}`,
          })
          controlled.setPhysicalExitHook(() => {
            liveSlots--
          })
          created.push(controlled)
          return controlled.asWorker()
        }
      },
    )

    const platform = defaultSharedMemoryPlatform
    const ledger = new SharedMemoryLedger(platform)
    const reservations = ledger.openRuntime(platform)
    const sharedGuests = new SharedMemoryHost(reservations, () => {}, {
      set: setTimeout,
      clear: clearTimeout,
    })
    const workers = new ReadyWorkerPool({
      mainSpareLocks: () => locks as unknown as LockManager,
    })
    const threadParks = new ThreadParkManager(reservations, () => true)
    const terminalOutputs = new TerminalOutputs(
      { table: new ProcessTable(new ProcessIdentityAllocator()) },
      () => false,
      () => {},
    )
    const socketLanes = new SocketLaneManager({
      reservations,
      suspended: () => false,
      report: () => {},
    })

    try {
      // Fill standing clean main spare taking slot 1 of 1.
      workers.fillMain(builtinPreview1())
      await flushMicrotasks()
      const spare = created[0]!
      expect(liveSlots).toBe(1)

      const mainTransport = createWorkerProcessTransport({
        pid: 10,
        job: 1,
        identity: new ProcessIdentityAllocator().buffer,
      })
      const shared = createSharedGuest(sharedGuests, mainTransport, {
        initialPages: pages(1),
        actualMaximumPages: pages(2),
        sourceMaximumPages: pages(2),
        threaded: true,
      })
      shared.launch = {
        worker: "https://example.test/custom-thread.js",
        request: {
          module: new WebAssembly.Module(SHARED_MODULE_BYTES),
          args: [],
          env: {},
          interruptible: false,
        },
      }
      let ownerBindings = 0
      const attachments = new ThreadAttachmentEpoch(
        1,
        [
          ownerAttachment({
            register: () => {
              ownerBindings++
              return { key: 99, channel: {} as never }
            },
            retire: () => undefined,
            stopped: () => {},
          }),
        ],
        () => {},
      )
      const mainChild = {
        generation: 1,
        identity: { pid: 10, parentPid: 1, rootPid: 1, job: 1, directory: "d" },
        context: {
          pid: 10,
          generation: 1,
          request: { executable: "/bin/shared" },
          registerRevocation() {},
        },
        sharedGuest: shared,
        attachments,
        ownerImage: 1,
        stopping: undefined,
      } as unknown as RuntimeChild

      const failedTickets: number[] = []
      const threadImageHost: Partial<ImageHost> = {
        threadReady() {},
        threadFailed: (ticket) => failedTickets.push(ticket),
        report: (error) => {
          throw error
        },
      }
      const host: ThreadLaunchHost = {
        reservations,
        companions: new CompanionModuleCache({ reservations }),
        threadParks,
        socketLanes,
        egress: { acceptImage() {} },
        laneProcess: () => ({
          egress: undefined,
          image: { generation: 1, graphicsEligible: () => false },
        }),
        filesystem: {
          connect: () => ({}) as never,
          initProcessCwd: async () => ({ commit: async () => {}, rollback: async () => {} }),
          revoke() {},
          reap() {},
          quiesce: async () => {},
          serveKernelEndpoints: async () => {},
        },
        workers,
        pipes: { recoverReservations() {}, acknowledgeWorkerStopped() {} } as never,
        pipeReturns: new PipeReturns(),
        terminalOutputs,
        hostIdentity: null,
        bootEpochNs: bootEpochNs(),
        images: threadImageHost as ImageHost,
        registerPark: () => () => {},
        mainImage: (pid, key) => (pid === 10 && key === 1 ? mainChild : undefined),
        enrollOperations: () => undefined,
        processMessage() {},
        processEnded() {},
        processFailed() {},
      }

      const threads = createThreadImages(host)
      threads.launch({
        pid: 10,
        mainImage: 1,
        tid: 2,
        startArg: 0,
        ticket: 77,
        creator: 1,
        rooted: false,
      })

      // Spare is evicted while ownerImage was NOT yet bound!
      await until(() => spare.terminated)
      expect(ownerBindings).toBe(0)
      expect(attachments.step(AttachmentName.OWNER, 2)).toBeUndefined()

      // Retire the epoch and seal backing while spare's physical exit proof is still withheld!
      attachments.retire()
      shared.sealed = true
      shared.alias.abortBeforeTransfer()
      shared.backing.seal("exit")
      // No stray secondary alias exists on shared.backing, so backing.fence() succeeds immediately!
      await shared.backing.fence({ kind: "no-agent" })

      // Complete spare's exit on a later macrotask -> epochOpen() fails synchronously, zero retry Worker!
      onLaterMacrotask(() => spare.completePhysicalExit())
      await until(() => failedTickets.includes(77))
      expect(created).toHaveLength(1)
      expect(ownerBindings).toBe(0)
    } finally {
      for (const worker of created) worker.completePhysicalExit()
      workers.dispose()
      reservations.dispose()
      restoreWorker()
    }
  },
  SUBPROCESS_TEST_MS,
)

test(
  "late runtime.processes() gates immediate takeWorker across standing and expiring spares while preserving shared promise identity",
  async () => {
    // Case A: Standing clean spare when runtime.processes() is first called.
    {
      const harness = new RuntimeQuotaHarness()
      const restore = harness.install()
      const runtime = createRuntimeWith(
        { filesystem: { storage: "memory" } },
        { mainSpareLocks: () => harness.locks as unknown as LockManager },
      )
      let taken: Worker | undefined
      try {
        await installBasicPrograms(runtime)
        expect((await runtime.run("/bin/noop")).exit?.code).toBe(0)
        await until(() => harness.spares().some((entry) => !entry.terminated))
        const spare = harness.spares().find((entry) => !entry.terminated)!
        const sparesBeforeHandout = harness.spares().length
        await flushMicrotasks()

        harness.holdTerminatedSpares = true
        harness.slotCap = harness.liveCountedSlots

        const first = runtime.processes()
        // Shared public promise identity is preserved.
        expect(runtime.processes()).toBe(first)
        await until(() => spare.terminated)

        let resolved = false
        void first.then(() => {
          resolved = true
        })
        await flushMicrotasks()
        expect(resolved).toBe(false)

        onLaterMacrotask(() => spare.completePhysicalExit())
        const service = await first
        expect(resolved).toBe(true)

        // Immediate takeWorker() succeeds on the freed last slot and never gets the pre-armed spare!
        taken = service.takeWorker("https://example.test/external-root.js")
        expect(taken).not.toBe(spare.worker)
        expect(service.isIdleWorker(taken)).toBe(false)
        expect(service.isIdleWorker(spare.worker)).toBe(false)

        // Further commands create zero main spares after processes() was handed out.
        harness.slotCap = Number.POSITIVE_INFINITY
        harness.holdTerminatedSpares = false
        expect((await runtime.run("/bin/noop")).exit?.code).toBe(0)
        expect(harness.spares()).toHaveLength(sparesBeforeHandout)
      } finally {
        taken?.terminate()
        harness.releaseAllHeldExits()
        await runtime.dispose().catch(() => {})
        restore()
      }
    }

    // Case B: In-progress idle expiry when runtime.processes() is called.
    {
      const harness = new RuntimeQuotaHarness()
      const { clock, advance } = manualClock()
      const restore = harness.install()
      const runtime = createRuntimeWith(
        { filesystem: { storage: "memory" } },
        {
          mainSpareClock: clock,
          mainSpareLocks: () => harness.locks as unknown as LockManager,
        },
      )
      try {
        await installBasicPrograms(runtime)
        expect((await runtime.run("/bin/noop")).exit?.code).toBe(0)
        await until(() => harness.spares().some((entry) => !entry.terminated))
        const spare = harness.spares().find((entry) => !entry.terminated)!
        await flushMicrotasks()

        harness.holdTerminatedSpares = true
        advance(IDLE_THREAD_WORKER_MS)
        expect(spare.terminated).toBe(true)
        expect(spare.exited).toBe(false)

        const first = runtime.processes()
        expect(runtime.processes()).toBe(first)
        let resolved = false
        void first.then(() => {
          resolved = true
        })
        await flushMicrotasks()
        expect(resolved).toBe(false)

        onLaterMacrotask(() => spare.completePhysicalExit())
        await first
        expect(resolved).toBe(true)
      } finally {
        harness.releaseAllHeldExits()
        await runtime.dispose().catch(() => {})
        restore()
      }
    }
  },
  SUBPROCESS_TEST_MS,
)

test(
  "first runtime.display() disables and settles standing or expiring clean main spares before resolving",
  async () => {
    const harness = new RuntimeQuotaHarness()
    const restore = harness.install()
    const runtime = createRuntimeWith(
      { filesystem: { storage: "memory" } },
      { mainSpareLocks: () => harness.locks as unknown as LockManager },
    )
    try {
      await installBasicPrograms(runtime)
      expect((await runtime.run("/bin/noop")).exit?.code).toBe(0)
      await until(() => harness.spares().some((entry) => !entry.terminated))
      const spare = harness.spares().find((entry) => !entry.terminated)!
      const sparesBeforeDisplay = harness.spares().length
      await flushMicrotasks()

      harness.holdTerminatedSpares = true
      harness.slotCap = harness.liveCountedSlots

      const first = runtime.display()
      expect(runtime.display()).toBe(first)
      await until(() => spare.terminated)

      let resolved = false
      void first.then(() => {
        resolved = true
      })
      await flushMicrotasks()
      expect(resolved).toBe(false)

      onLaterMacrotask(() => spare.completePhysicalExit())
      const display = await first
      expect(resolved).toBe(true)
      expect(typeof display.createSurface).toBe("function")

      // Later commands do not refill clean main spares once display() was handed out.
      harness.slotCap = Number.POSITIVE_INFINITY
      harness.holdTerminatedSpares = false
      expect((await runtime.run("/bin/noop")).exit?.code).toBe(0)
      expect(harness.spares()).toHaveLength(sparesBeforeDisplay)
    } finally {
      harness.releaseAllHeldExits()
      await runtime.dispose().catch(() => {})
      restore()
    }
  },
  SUBPROCESS_TEST_MS,
)

test(
  "opfsIo withCatalogWorker and open() reclaim a clean main spare on last-slot QuotaExceededError and retry once",
  async () => {
    const locks = new FakeLocks()
    const createdSpares: ControlledSpareWorker[] = []
    let liveSlots = 0
    const slotCap = 1
    let spareIndex = 1
    const restoreWorker = swapGlobalWorker(
      class {
        constructor(_url: string | URL, _opts?: WorkerOptions) {
          if (liveSlots >= slotCap) throw quotaExceededError()
          liveSlots++
          const spare = new ControlledSpareWorker({ locks, clientId: `opfs-spare-${spareIndex++}` })
          spare.setPhysicalExitHook(() => {
            liveSlots--
          })
          createdSpares.push(spare)
          return spare.asWorker()
        }
      },
    )

    const workers = new ReadyWorkerPool({
      mainSpareLocks: () => locks as unknown as LockManager,
    })
    const opfsHost = new OpfsIoHost()
    const opfsWorkers: TestOpfsWorker[] = []
    let opfsAttempts = 0
    const owner = opfsHost.owner({
      reclaimWorkerSlot: () => workers.evictAndSettleMainSpare(),
      opfsIo: () => {
        opfsAttempts++
        if (liveSlots >= slotCap) throw quotaExceededError("OPFS Worker quota")
        liveSlots++
        const worker = new TestOpfsWorker()
        opfsWorkers.push(worker)
        const nativeWorker = worker.asWorker()
        const origTerminate = nativeWorker.terminate.bind(nativeWorker)
        let freed = false
        nativeWorker.terminate = () => {
          if (!freed) {
            freed = true
            liveSlots = Math.max(0, liveSlots - 1)
          }
          return origTerminate()
        }
        return nativeWorker
      },
    })

    try {
      // Part 1: Dynamic mount owner.open() hits QuotaExceededError, reclaims spare #1, retries once.
      workers.fillMain(builtinPreview1())
      await flushMicrotasks()
      const spare1 = createdSpares[0]!
      expect(liveSlots).toBe(1)

      const opening = owner.open()
      await until(() => spare1.terminated)
      expect(opfsAttempts).toBe(1)
      onLaterMacrotask(() => spare1.completePhysicalExit())
      const lease = await opening
      expect(opfsAttempts).toBe(2)
      expect(lease.maxHandles).toBeGreaterThan(0)
      owner.accept(lease.leaseId)
      opfsWorkers[0]?.port?.close()
      await owner.stop(false)
      expect(liveSlots).toBe(0)

      // Part 2: withCatalogWorker() hits QuotaExceededError, reclaims spare #2, retries once.
      const opfsHost2 = new OpfsIoHost()
      let catalogAttempts = 0
      const owner2 = opfsHost2.owner({
        reclaimWorkerSlot: () => workers.evictAndSettleMainSpare(),
        opfsIo: () => {
          catalogAttempts++
          if (liveSlots >= slotCap) throw quotaExceededError("OPFS catalog quota")
          liveSlots++
          const worker = new TestOpfsWorker()
          const nativeWorker = worker.asWorker()
          const origTerminate = nativeWorker.terminate.bind(nativeWorker)
          let freed = false
          nativeWorker.terminate = () => {
            if (!freed) {
              freed = true
              liveSlots = Math.max(0, liveSlots - 1)
            }
            return origTerminate()
          }
          return nativeWorker
        },
      })
      workers.fillMain(builtinPreview1())
      await flushMicrotasks()
      const spare2 = createdSpares[1]!
      expect(liveSlots).toBe(1)

      let ranCatalog = false
      const catalogRun = owner2.withCatalogWorker(async () => {
        ranCatalog = true
        return "ok"
      })
      await until(() => spare2.terminated)
      expect(catalogAttempts).toBe(1)
      onLaterMacrotask(() => spare2.completePhysicalExit())
      expect(await catalogRun).toBe("ok")
      expect(ranCatalog).toBe(true)
      expect(catalogAttempts).toBe(2)
      await owner2.stop(false)
      expect(OpfsMessage.ATTACH).toBe("attach-port")
    } finally {
      for (const spare of createdSpares) spare.completePhysicalExit()
      workers.dispose()
      restoreWorker()
    }
  },
  SUBPROCESS_TEST_MS,
)

test(
  "ExecReservations adopts standing clean spare and replacementRoom awaits expiring spare on QuotaExceededError",
  async () => {
    // Part 1: End-to-end exec adopts clean main spare cleanly.
    const harness = new RuntimeQuotaHarness()
    const { clock, advance } = manualClock()
    const restore = harness.install()
    const runtime = createRuntimeWith(
      { filesystem: { storage: "memory" } },
      {
        mainSpareClock: clock,
        mainSpareLocks: () => harness.locks as unknown as LockManager,
      },
    )
    try {
      await installBasicPrograms(runtime, [
        { path: "/bin/exec-caller", bytes: EXEC_CALLER_BYTES },
        { path: "/bin/target", bytes: PRIVATE_MODULE_BYTES },
      ])
      expect((await runtime.run("/bin/noop")).exit?.code).toBe(0)
      await until(() => harness.spares().some((entry) => !entry.terminated))
      const spare1 = harness.spares().find((entry) => !entry.terminated)!
      await flushMicrotasks()

      const execRun = await runtime.run("/bin/exec-caller")
      expect(execRun.exit?.code).toBe(0)
      expect(spare1.posted.length).toBeGreaterThanOrEqual(2)
      advance(IDLE_THREAD_WORKER_MS)
      await flushMicrotasks()
    } finally {
      harness.releaseAllHeldExits()
      await runtime.dispose().catch(() => {})
      restore()
    }

    // Part 2: Direct ExecReservations.reserve() during expiring spare hits QuotaExceededError,
    // replacementRoom (idleRoom) awaits macrotask exit proof, then reserve() succeeds on retry.
    const locks = new FakeLocks()
    const { clock: manual, advance: step } = manualClock()
    const created: ControlledSpareWorker[] = []
    let liveSlots = 0
    const slotCap = 1
    let nextClient = 1
    const restoreUnit = swapGlobalWorker(
      class {
        constructor(_url: string | URL, _opts?: WorkerOptions) {
          if (liveSlots >= slotCap) throw quotaExceededError("exec preload quota")
          liveSlots++
          const worker = new ControlledSpareWorker({
            locks,
            clientId: `exec-room-${nextClient++}`,
            autoExitOnTerminate: false,
          })
          worker.setPhysicalExitHook(() => {
            liveSlots--
          })
          created.push(worker)
          return worker.asWorker()
        }
      },
    )
    const platform = defaultSharedMemoryPlatform
    const ledger = new SharedMemoryLedger(platform)
    const reservations = ledger.openRuntime(platform)
    const sharedGuests = new SharedMemoryHost(reservations, () => {}, {
      set: setTimeout,
      clear: clearTimeout,
    })
    const threadParks = new ThreadParkManager(reservations, () => true)
    const workers = new ReadyWorkerPool({
      mainSpareClock: manual,
      mainSpareLocks: () => locks as unknown as LockManager,
    })
    const admissions = new WorkerAdmissions(sharedGuests, threadParks, () =>
      reservations.sizing.groupShape(),
    )
    const identities = new ProcessIdentityAllocator()
    const successor = createWorkerProcessTransport({
      pid: 33,
      job: 1,
      identity: identities.buffer,
    })
    successor.data = { filesystem: createTestVfsIdentity() }
    const execs = new ExecReservations(
      admissions,
      { preview1Worker: () => builtinPreview1() },
      {
        transport: { execSuccessor: () => successor } as unknown as WorkerProcessBroker,
        workers,
      },
      { suspended: () => false, report: () => {} },
    )
    try {
      workers.fillMain(builtinPreview1())
      await flushMicrotasks()
      const expiring = created[0]!
      // Start idle expiry so spare is stopping (not takeable) while still holding slot 1 of 1!
      step(IDLE_THREAD_WORKER_MS)
      expect(expiring.terminated).toBe(true)
      expect(liveSlots).toBe(1)

      const resolved = {
        kind: "module" as const,
        module: new WebAssembly.Module(PRIVATE_MODULE_BYTES),
        adapter: "waffle-preview1",
        execution: {
          kind: "guest" as const,
          preview1: true as const,
          launch: () => ({ terminate() {} }),
        },
        interruptible: false,
      }
      let thrown: unknown
      try {
        execs.reserve(33, "/bin/target", resolved, undefined)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(DOMException)
      const room = idleRoom(thrown, workers)
      expect(room).toBeDefined()
      onLaterMacrotask(() => expiring.completePhysicalExit())
      await room
      expect(liveSlots).toBe(0)

      // Retry after replacementRoom settles succeeds cleanly!
      const reservation = execs.reserve(33, "/bin/target", resolved, undefined)
      expect(reservation?.preloaded).toBeDefined()
      await reservation!.preloaded!.ready()
      onLaterMacrotask(() => created[1]!.completePhysicalExit())
      await reservation!.preloaded!.stop()
      await reservation!.release()
    } finally {
      for (const worker of created) worker.completePhysicalExit()
      workers.dispose()
      reservations.dispose()
      restoreUnit()
    }
  },
  SUBPROCESS_TEST_MS,
)

test(
  "late external adapter waits for spare stop settlement before receiving service without calling runtime.processes()",
  async () => {
    const { harness, restore, runtime } = createQuotaRuntime()
    try {
      await installBasicPrograms(runtime)

      // Warm up standing clean built-in main spare via a private command.
      expect((await runtime.run("/bin/noop")).exit?.code).toBe(0)
      await until(() => harness.spares().some((entry) => !entry.terminated))
      const spare = harness.spares().find((entry) => !entry.terminated)!
      await flushMicrotasks()

      // Register a late external adapter WITHOUT calling runtime.processes(), while exit is withheld.
      harness.holdTerminatedSpares = true
      let adapterCalls = 0
      runtime.registerAdapter("late-launch", (context, service) => {
        adapterCalls++
        return service.launchWorker(context, {
          worker: builtinPreview1(),
          request: {
            module: context.module,
            args: context.request.argv,
            env: context.request.env,
            interruptible: context.interruptible,
          },
        })
      })
      await runtime.filesystem.writeFile("/bin/late", PRIVATE_MODULE_BYTES, { mode: 0o755 })
      runtime.registerProgram("/bin/late", {
        adapter: "late-launch",
        source: () => PRIVATE_MODULE_BYTES,
      })
      expect(spare.terminated).toBe(true)
      expect(spare.exited).toBe(false)
      expect(harness.liveCountedSlots).toBe(1)

      // Exact demand ceiling (1 notification relay + 1 preview1 Worker): skipping the wait would fail
      // synchronously with QuotaExceededError -> start-failed/EIO because spare holds 1 slot.
      harness.slotCap = 2
      const settleSpy = spyOn(ReadyWorkerPool.prototype, "settleMainSpare")
      try {
        const running = runtime.run("/bin/late")
        await until(() => settleSpy.mock.calls.length === 1)
        await flushMicrotasks()
        expect(adapterCalls).toBe(0)
        expect(harness.quotaErrors).toEqual([])

        harness.holdTerminatedSpares = false
        onLaterMacrotask(() => spare.completePhysicalExit())
        const result = await running
        expect(result.exit?.code).toBe(0)
        expect(adapterCalls).toBe(1)
        expect(harness.quotaErrors).toEqual([])
      } finally {
        settleSpy.mockRestore()
      }
    } finally {
      harness.releaseAllHeldExits()
      await runtime.dispose()
      restore()
    }
  },
  SUBPROCESS_TEST_MS,
)

test(
  "late external adapter rechecks liveness and never receives service if runtime disposes while waiting",
  async () => {
    const { harness, restore, runtime } = createQuotaRuntime()
    const settleSpy = spyOn(ReadyWorkerPool.prototype, "settleMainSpare")
    try {
      await installBasicPrograms(runtime)
      expect((await runtime.run("/bin/noop")).exit?.code).toBe(0)
      await until(() => harness.spares().some((entry) => !entry.terminated))
      const spare = harness.spares().find((entry) => !entry.terminated)!
      await flushMicrotasks()

      harness.holdTerminatedSpares = true
      let adapterCalls = 0
      runtime.registerAdapter("late-disposed", () => {
        adapterCalls++
        return { terminate() {} }
      })
      await runtime.filesystem.writeFile("/bin/late-disposed", PRIVATE_MODULE_BYTES, {
        mode: 0o755,
      })
      runtime.registerProgram("/bin/late-disposed", {
        adapter: "late-disposed",
        source: () => PRIVATE_MODULE_BYTES,
      })
      expect(spare.terminated).toBe(true)

      const pendingRun = runtime.run("/bin/late-disposed")
      await until(() => settleSpy.mock.calls.length === 1)
      expect(adapterCalls).toBe(0)

      const disposing = runtime.dispose()
      harness.holdTerminatedSpares = false
      onLaterMacrotask(() => spare.completePhysicalExit())
      await disposing
      await expect(pendingRun).rejects.toThrow()
      expect(adapterCalls).toBe(0)
    } finally {
      settleSpy.mockRestore()
      harness.releaseAllHeldExits()
      await runtime.dispose()
      restore()
    }
  },
  SUBPROCESS_TEST_MS,
)

test(
  "failed expiry terminate() stays reclaimable: one-shot refusal recovers before installImage and persistent refusal propagates",
  async () => {
    const { harness, advance, restore, runtime } = createQuotaRuntime()
    const prepareSpy = spyOn(MainImageLauncher.prototype, "prepare")
    try {
      await installBasicPrograms(runtime)

      // Part 1: One-shot expiry terminate() refusal while runtime is live.
      expect((await runtime.run("/bin/noop")).exit?.code).toBe(0)
      await until(() => harness.spares().some((entry) => !entry.terminated))
      const spare1 = harness.spares().find((entry) => !entry.terminated)!
      await flushMicrotasks()

      let terminateFailures = 0
      harness.terminateFailure = (entry) => {
        if (entry.isMainSpare() && terminateFailures === 0) {
          terminateFailures++
          return new Error("transient expiry terminate refusal")
        }
        return undefined
      }
      harness.holdTerminatedSpares = true
      advance(IDLE_THREAD_WORKER_MS)
      await flushMicrotasks()
      expect(terminateFailures).toBe(1)
      expect(spare1.terminated).toBe(false)
      expect(harness.liveCountedSlots).toBe(1)

      // Exact demand ceiling (1 relay + 1 preview1 Worker); failed spare still occupies 1 slot.
      harness.slotCap = 2
      const preparesBeforeRecovery = prepareSpy.mock.calls.length
      const recoveredRun = runtime.run("/bin/noop")
      await until(() => spare1.terminated)
      await flushMicrotasks()
      // Retried stop must wait for physical exit proof BEFORE prepare()/installImage().
      expect(prepareSpy.mock.calls.length).toBe(preparesBeforeRecovery)
      expect(harness.quotaErrors).toEqual([])

      harness.holdTerminatedSpares = false
      onLaterMacrotask(() => spare1.completePhysicalExit())
      expect((await recoveredRun).exit?.code).toBe(0)
      expect(prepareSpy.mock.calls.length).toBe(preparesBeforeRecovery + 1)
      harness.quotaErrors.length = 0

      // Part 2: Persistent expiry terminate() refusal propagates before installImage and processes().
      harness.slotCap = Number.POSITIVE_INFINITY
      expect((await runtime.run("/bin/noop")).exit?.code).toBe(0)
      await until(() => harness.spares().some((entry) => !entry.terminated))
      const spare2 = harness.spares().find((entry) => !entry.terminated)!
      await flushMicrotasks()

      let persistentCalls = 0
      harness.terminateFailure = (entry) => {
        if (!entry.isMainSpare()) return undefined
        persistentCalls++
        return new Error("persistent expiry terminate refusal")
      }
      advance(IDLE_THREAD_WORKER_MS)
      await flushMicrotasks()
      expect(persistentCalls).toBe(1)
      expect(spare2.terminated).toBe(false)

      harness.slotCap = 2
      const preparesBeforeRefusal = prepareSpy.mock.calls.length
      const refusedResult = await runtime.run("/bin/noop")
      // Failed pre-clear propagates before MainImageLauncher.prepare()/installImage() runs,
      // and leaves the runtime live without faulting the process observation.
      expect(prepareSpy.mock.calls.length).toBe(preparesBeforeRefusal)
      expect(refusedResult.exit?.code).not.toBe(0)
      expect(harness.quotaErrors).toEqual([])
      expect(persistentCalls).toBeGreaterThanOrEqual(2)

      // runtime.processes() also propagates the remaining failure before handing out service.
      await expect(runtime.processes()).rejects.toThrow("persistent expiry terminate refusal")

      // Once the refusal clears, a subsequent runtime.processes() retries and succeeds.
      harness.terminateFailure = undefined
      const service = await runtime.processes()
      expect(spare2.exited).toBe(true)
      expect(service).toBeDefined()
    } finally {
      prepareSpy.mockRestore()
      harness.terminateFailure = undefined
      harness.releaseAllHeldExits()
      await runtime.dispose()
      restore()
    }
  },
  SUBPROCESS_TEST_MS,
)

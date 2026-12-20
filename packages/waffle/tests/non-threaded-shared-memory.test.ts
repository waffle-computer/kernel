import { afterEach, describe, expect, test } from "bun:test"
import {
  bytes,
  declareSharedMemoryPlatform,
  PAGE_BYTES,
  pages,
  SharedMemoryAdmissionError,
  SharedMemoryLedger,
  type ProcessPlan,
  type RuntimeReservations,
  type SharedGuestAlias,
} from "../memory/reservations.js"
import {
  PROGRAM_MAX_MEMORY_PAGES,
  SHARED_MEMORY_MAX_PAGES,
  THREAD_DEFAULT_MEMORY_PAGES,
} from "../memory/shared-memory-limits.js"
import {
  declareSharedMemoryModule,
  inspectSharedMemorySource,
  sharedMemoryModuleDeclaration,
} from "../memory/declarations.js"
import { isThreadedWorkerRequest } from "../browser/worker/dependencies.js"
import { CONTROL_GRANT_BYTES, CONTROL_GRANT_STATE_BYTES } from "../memory/control.js"
import type { RuntimeWorkerRequest } from "../browser/worker/contracts.js"
import { BrowserProcessBroker } from "../browser/process-broker.js"
import { ProcessIdentityAllocator } from "../proc/identity.js"
import { ProcessTable } from "../proc/table.js"
import { ExecutableRegistry } from "../proc/registry.js"
import { unusedProcessFilesystem } from "./fixtures/unused-process-filesystem.js"
import { ProducerMemoryRegistry } from "../vfs/worker/producer-memory-host.js"
import type { ContextKey } from "../vfs/types.js"

const SHARED_WITH_MAX = 0x03
const UNSHARED_WITH_MAX = 0x01
const UNSHARED_NO_MAX = 0x00

function uleb(value: number): number[] {
  const out: number[] = []
  let v = value >>> 0
  do {
    let byte = v & 0x7f
    v >>>= 7
    if (v !== 0) byte |= 0x80
    out.push(byte)
  } while (v !== 0)
  return out
}

function section(id: number, body: readonly number[]): number[] {
  return [id, ...uleb(body.length), ...body]
}

function str(text: string): number[] {
  const encoded = Array.from(new TextEncoder().encode(text))
  return [...uleb(encoded.length), ...encoded]
}

function buildModuleBytes(options: {
  readonly memoryImport?: {
    readonly flags: number
    readonly initial: number
    readonly maximum?: number
  }
  readonly definesMemory?: boolean
  readonly threadSpawn?: boolean
  readonly threadStart?: boolean
}): Uint8Array {
  const types = section(1, [
    3,
    0x60,
    0,
    0, // type 0: () -> ()
    0x60,
    2,
    0x7f,
    0x7f,
    0, // type 1: (i32, i32) -> ()
    0x60,
    1,
    0x7f,
    1,
    0x7f, // type 2: (i32) -> i32
  ])
  const importEntries: number[][] = []
  if (options.memoryImport) {
    const { flags, initial, maximum } = options.memoryImport
    const limits =
      maximum === undefined
        ? [flags, ...uleb(initial)]
        : [flags, ...uleb(initial), ...uleb(maximum)]
    importEntries.push([...str("env"), ...str("memory"), 0x02, ...limits])
  }
  if (options.threadSpawn) {
    importEntries.push([...str("wasi"), ...str("thread-spawn"), 0x00, 2])
  }
  const imports = importEntries.length
    ? section(2, [...uleb(importEntries.length), ...importEntries.flat()])
    : []
  const funcTypes = options.threadStart ? [0, 1] : [0]
  const funcs = section(3, [...uleb(funcTypes.length), ...funcTypes])
  const memory = options.definesMemory ? section(5, [1, UNSHARED_WITH_MAX, 1, 2]) : []
  const startIdx = options.threadSpawn ? 1 : 0
  const exportEntries: number[][] = [[...str("_start"), 0x00, ...uleb(startIdx)]]
  if (options.threadStart) {
    exportEntries.push([...str("wasi_thread_start"), 0x00, ...uleb(startIdx + 1)])
  }
  const exports = section(7, [...uleb(exportEntries.length), ...exportEntries.flat()])
  const bodies = funcTypes.map(() => [2, 0, 0x0b])
  const code = section(10, [...uleb(bodies.length), ...bodies.flat()])
  return new Uint8Array(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(types, imports, funcs, memory, exports, code),
  )
}

function refusal(create: () => unknown): SharedMemoryAdmissionError {
  try {
    create()
  } catch (error) {
    if (error instanceof SharedMemoryAdmissionError) return error
    throw error
  }
  throw new Error("expected a shared-memory admission refusal")
}

const runtimes = new Set<RuntimeReservations>()

afterEach(() => {
  for (const rt of runtimes) rt.dispose()
  runtimes.clear()
})

describe("Non-threaded shared-memory Wasm profile & admission", () => {
  test("keeps the stock defaults and admits large maxima only when initial memory needs them", () => {
    expect(PROGRAM_MAX_MEMORY_PAGES).toBe(4096)
    expect(THREAD_DEFAULT_MEMORY_PAGES).toBe(512)
    expect(SHARED_MEMORY_MAX_PAGES * PAGE_BYTES).toBe(0xf000_0000)

    // [threaded, initial, declared maximum, admitted maximum (undefined = refused)]
    const cases: readonly (readonly [boolean, number, number, number | undefined])[] = [
      // Declared maxima up to 256 MiB are kept as declared.
      [false, 2, 4096, 4096],
      [true, 2, 512, 512],
      [true, 2, 1024, 1024],
      [true, 2, 4096, 4096],
      // Larger stock declarations still run at the default when their initial memory fits it.
      [false, 2, 4097, 4096],
      [true, 2, 4097, 512],
      [true, 2, 16384, 512],
      [true, 2, 65536, 512],
      [false, 4096, 65536, 4096],
      [true, 512, 16384, 512],
      // Initial memory above the default keeps the declared maximum, up to the 3.75 GiB ceiling.
      [false, 4097, 4097, 4097],
      [true, 513, 16384, 16384],
      [true, 4097, 4097, 4097],
      [true, 16384, 61440, 61440],
      [false, 16384, 61440, 61440],
      [true, 16384, 65536, 61440],
      [false, 61440, 65536, 61440],
      // Initial memory above the ceiling is refused.
      [true, 61441, 65536, undefined],
      [false, 61441, 65536, undefined],
    ]
    for (const [threaded, initial, maximum, admitted] of cases) {
      const source = buildModuleBytes({
        memoryImport: { flags: SHARED_WITH_MAX, initial, maximum },
        threadSpawn: threaded,
        threadStart: threaded,
      })
      if (admitted === undefined) {
        expect(() => inspectSharedMemorySource(source)).toThrow(
          /initial pages exceed the 61440-page ceiling/,
        )
        continue
      }
      expect(inspectSharedMemorySource(source)).toEqual({
        initialPages: pages(initial),
        actualMaximumPages: pages(admitted),
        sourceMaximumPages: pages(maximum),
        threaded,
      })
    }
  })

  test("rejects unshared, unbounded, defined-memory, or wasi_thread_start-only shapes", () => {
    expect(
      inspectSharedMemorySource(
        buildModuleBytes({
          memoryImport: { flags: UNSHARED_WITH_MAX, initial: 1, maximum: 4 },
        }),
      ),
    ).toBeUndefined()

    expect(() =>
      inspectSharedMemorySource(
        buildModuleBytes({
          memoryImport: { flags: SHARED_WITH_MAX, initial: 1, maximum: 4 },
          definesMemory: true,
        }),
      ),
    ).toThrow(/Unsupported non-threaded shared-memory/)

    expect(() =>
      inspectSharedMemorySource(
        buildModuleBytes({
          memoryImport: { flags: SHARED_WITH_MAX, initial: 1, maximum: 4 },
          threadStart: true,
        }),
      ),
    ).toThrow(/Unsupported non-threaded shared-memory/)

    expect(
      inspectSharedMemorySource(
        buildModuleBytes({
          memoryImport: { flags: UNSHARED_NO_MAX, initial: 1 },
        }),
      ),
    ).toBeUndefined()
  })

  test("decouples req.sharedMemory from threaded and allows graphics grant on non-threaded SHM", async () => {
    const fakeMem = new WebAssembly.Memory({ initial: 1, maximum: 4, shared: true })
    const threadedBytes = buildModuleBytes({
      memoryImport: { flags: SHARED_WITH_MAX, initial: 1, maximum: 4 },
      threadSpawn: true,
      threadStart: true,
    })
    const threadedMod = await WebAssembly.compile(threadedBytes)
    declareSharedMemoryModule(threadedMod, inspectSharedMemorySource(threadedBytes)!)
    expect(sharedMemoryModuleDeclaration(threadedMod)?.threaded).toBe(true)

    const shmBytes = buildModuleBytes({
      memoryImport: { flags: SHARED_WITH_MAX, initial: 1, maximum: 4 },
    })
    const shmMod = await WebAssembly.compile(shmBytes)
    declareSharedMemoryModule(shmMod, inspectSharedMemorySource(shmBytes)!)
    expect(sharedMemoryModuleDeclaration(shmMod)?.threaded).toBe(false)

    const nonThreadedReq = {
      module: shmMod,
      sharedMemory: fakeMem,
      threaded: false,
    } as unknown as RuntimeWorkerRequest
    const threadedReq = {
      module: threadedMod,
      sharedMemory: fakeMem,
      threaded: true,
    } as unknown as RuntimeWorkerRequest
    const inferredThreadedReq = {
      module: threadedMod,
      sharedMemory: fakeMem,
    } as unknown as RuntimeWorkerRequest
    const inferredNonThreadedReq = {
      module: shmMod,
      sharedMemory: fakeMem,
    } as unknown as RuntimeWorkerRequest

    expect(isThreadedWorkerRequest(nonThreadedReq)).toBe(false)
    expect(isThreadedWorkerRequest(threadedReq)).toBe(true)
    expect(isThreadedWorkerRequest(inferredThreadedReq)).toBe(true)
    expect(isThreadedWorkerRequest(inferredNonThreadedReq)).toBe(false)

    // Verify BrowserProcessBroker accepts graphics grants on both threaded and non-threaded SHM
    // images while still rejecting memory groups on both.
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(128 * 1024 ** 2),
      counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
    })
    const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
    runtimes.add(reservations)
    const identities = new ProcessIdentityAllocator()
    const table = new ProcessTable(identities)
    const broker = new BrowserProcessBroker({
      reservations,
      identities,
      table,
      registry: new ExecutableRegistry(),
      filesystem: unusedProcessFilesystem(),
      launch() {
        throw new Error("launch-reached")
      },
    })

    const fakeGraphics = {
      connection: {} as never,
      dispose() {},
      retired: () => Promise.resolve(),
    }
    const pid = await broker.adoptRoot({
      memory: [
        { kind: "private", initialPages: pages(1), maximumPages: pages(2), origin: "defined" },
      ],
    })
    const record = table.get(pid)!
    const fakeContext = {
      pid,
      generation: record.image.generation,
      outcome: record.outcome,
    } as never

    let threadedErr: unknown
    try {
      broker.launchWorker(fakeContext, {
        worker: {} as never,
        request: { module: threadedMod } as never,
        graphics: fakeGraphics,
      })
    } catch (err) {
      threadedErr = err
    }
    expect(String(threadedErr)).not.toMatch(/graphics grant/)

    expect(() =>
      broker.launchWorker(fakeContext, {
        worker: {} as never,
        request: { module: threadedMod } as never,
        memoryGroup: "new",
      }),
    ).toThrow(/memory group/)

    // Non-threaded SHM passes the graphics guard (and only fails later at launch).
    let nonThreadedErr: unknown
    try {
      broker.launchWorker(fakeContext, {
        worker: {} as never,
        request: { module: shmMod } as never,
        graphics: fakeGraphics,
      })
    } catch (err) {
      nonThreadedErr = err
    }
    expect(String(nonThreadedErr)).not.toMatch(/graphics grant/)
  })
})

describe("SharedGuestBacking lifecycle: full max charge, exec seal, waffle-fs mapper join", () => {
  const webkitBounded = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(32 * 1024 ** 2),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  })
  const lifecyclePlatform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(512 * 1024 ** 2),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  })
  const owner = { directory: "shm-test", pid: 7, generation: 1 }

  function launchAlias(rt: RuntimeReservations, pid: number, alias: SharedGuestAlias) {
    const plan: ProcessPlan = {
      pid,
      executable: "non-threaded-shm",
      guest: { kind: "shared-alias", alias, owner: { ...owner, pid } },
      group: "none",
      controls: true,
      connection: true,
    }
    const ticket = rt.admit(plan)
    ticket.launched()
    return { ticket, memory: alias.transfer().memory }
  }

  const noopStop = {
    idle: () => {},
    terminate: () => {},
    cleanup: () => {},
  }

  test("charges FULL declared maximum before construction and rejects over-budget max on bounded platform", async () => {
    const ledger = new SharedMemoryLedger(webkitBounded)
    const rt = ledger.openRuntime(webkitBounded)
    runtimes.add(rt)

    // 16 MiB max fits in 32 MiB budget, even though initial is only 1 page (64 KiB).
    const backing = rt.sharedGuests.create({
      owner,
      initialPages: pages(1),
      actualMaximumPages: pages(256),
      sourceMaximumPages: pages(256),
    })
    expect(rt.snapshot().reservedBytes).toBe(bytes(256 * PAGE_BYTES))

    // A second 20 MiB max exceeds the remaining 16 MiB budget BEFORE construction.
    expect(() =>
      rt.sharedGuests.create({
        owner: { ...owner, pid: 8 },
        initialPages: pages(1),
        actualMaximumPages: pages(320),
        sourceMaximumPages: pages(320),
      }),
    ).toThrow(SharedMemoryAdmissionError)

    backing.seal("exit")
    await backing.fence({ kind: "no-agent" })
    expect(backing.retire()).toEqual({ kind: "awaiting-collection" })
  })

  test("charges a 3.75 GiB maximum in full and refuses it cleanly over budget or when the engine refuses", async () => {
    const largest = {
      owner,
      initialPages: pages(1),
      actualMaximumPages: pages(SHARED_MEMORY_MAX_PAGES),
      sourceMaximumPages: pages(SHARED_MEMORY_MAX_PAGES),
    }
    const largestBytes = SHARED_MEMORY_MAX_PAGES * PAGE_BYTES
    const fits = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(largestBytes),
      counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
    })
    const accepted = new SharedMemoryLedger(fits).openRuntime(fits)
    runtimes.add(accepted)
    const backing = accepted.sharedGuests.create(largest)
    expect(accepted.snapshot().reservedBytes).toBe(bytes(largestBytes))
    expect(() =>
      accepted.sharedGuests.create({
        ...largest,
        owner: { ...owner, pid: 8 },
        actualMaximumPages: pages(1),
      }),
    ).toThrow(SharedMemoryAdmissionError)
    backing.seal("exit")
    await backing.fence({ kind: "no-agent" })

    const lowMemory = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(1024 ** 3),
      counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
    })
    const refused = new SharedMemoryLedger(lowMemory).openRuntime(lowMemory)
    runtimes.add(refused)
    const overBudget = refusal(() => refused.sharedGuests.create(largest))
    expect(overBudget.code).toBe("ENOMEM")
    expect(overBudget.refusal).toMatchObject({ kind: "budget", requested: largestBytes })
    expect(refused.snapshot().reservedBytes).toBe(bytes(0))

    // An engine that cannot reserve the maximum (iOS Safari reserves it up front) throws a
    // RangeError at construction; admission turns that into ENOMEM and keeps nothing charged.
    const engineRefuses = new SharedMemoryLedger(fits, undefined, undefined, () => {
      throw new RangeError("Out of memory")
    }).openRuntime(fits)
    runtimes.add(engineRefuses)
    const platformRefusal = refusal(() => engineRefuses.sharedGuests.create(largest))
    expect(platformRefusal.code).toBe("ENOMEM")
    expect(platformRefusal.refusal.kind).toBe("platform")
    expect(platformRefusal.message).toBe(
      "Shared memory platform refused guest-memory: Out of memory",
    )
    expect(engineRefuses.snapshot().reservedBytes).toBe(bytes(0))
  })

  test("supports exec replacement sealing and joins waffle-fs mapper detach + Worker stop before retiring", async () => {
    const ledger = new SharedMemoryLedger(lifecyclePlatform)
    const rt = ledger.openRuntime(lifecyclePlatform)
    runtimes.add(rt)

    const backing = rt.sharedGuests.create({
      owner,
      initialPages: pages(1),
      actualMaximumPages: pages(64),
      sourceMaximumPages: pages(64),
    })
    const alias = backing.alias(1)
    const { memory } = launchAlias(rt, owner.pid, alias)

    const registry = new ProducerMemoryRegistry()
    const ctxKey = 42 as ContextKey
    registry.register(ctxKey, memory, backing)

    // Lazy VFS attachment mints a tracked waffle-fs mapper on SharedGuestBacking.
    const attachment = registry.handleRequest(ctxKey)
    expect(attachment?.memory).toBe(memory)

    // Exec replacement seals backing without process exit outcome.
    backing.seal("exec")
    // Physical Worker stop alone cannot retire while waffle-fs still maps!
    await alias.stop(noopStop)
    let fenceSettled = false
    const fencePromise = backing.fence({ kind: "images", revoked: Promise.resolve() }).then(() => {
      fenceSettled = true
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(fenceSettled).toBe(false)
    expect(backing.retire()).toEqual({ kind: "pending" })

    // Once waffle-fs detaches, the fence completes and backing retires to awaiting-collection.
    registry.handleDetached(ctxKey, attachment!.attachSeq)
    await fencePromise
    expect(fenceSettled).toBe(true)
    expect(backing.retire()).toEqual({ kind: "awaiting-collection" })
    // Subsequent lazy attachment is refused once sealed/retired.
    expect(registry.handleRequest(ctxKey)).toBeUndefined()
  })

  test("unproven VFS detach or unproven Worker stop keeps full declared maximum charged as Debt", async () => {
    const ledger = new SharedMemoryLedger(lifecyclePlatform)
    const rt = ledger.openRuntime(lifecyclePlatform)
    runtimes.add(rt)

    // Case 1: Worker stopped cleanly, but VFS detach failed (unproven).
    const b1 = rt.sharedGuests.create({
      owner,
      initialPages: pages(1),
      actualMaximumPages: pages(32),
      sourceMaximumPages: pages(32),
    })
    const a1 = b1.alias(1)
    const { memory: m1 } = launchAlias(rt, owner.pid, a1)
    const registry = new ProducerMemoryRegistry()
    const ctx1 = 101 as ContextKey
    registry.register(ctx1, m1, b1)
    expect(registry.handleRequest(ctx1)).toBeDefined()

    b1.seal("exit")
    await a1.stop(noopStop)
    registry.failDetach(ctx1, new Error("vfs detach timed out"))
    expect(b1.retire()).toEqual({ kind: "debt" })
    // The backing's failed fence also keeps its process control quota and state word as debt.
    const controlQuotaBytes = CONTROL_GRANT_BYTES + CONTROL_GRANT_STATE_BYTES
    expect(rt.snapshot().debtBytes).toBe(bytes(32 * PAGE_BYTES + controlQuotaBytes))

    // Case 2: VFS detached cleanly, but Worker stop failed (unproven stop).
    const b2 = rt.sharedGuests.create({
      owner: { ...owner, pid: 10 },
      initialPages: pages(1),
      actualMaximumPages: pages(32),
      sourceMaximumPages: pages(32),
    })
    const a2 = b2.alias(1)
    const { memory: m2 } = launchAlias(rt, 10, a2)
    const ctx2 = 102 as ContextKey
    registry.register(ctx2, m2, b2)
    const att2 = registry.handleRequest(ctx2)!

    b2.seal("exit")
    registry.handleDetached(ctx2, att2.attachSeq)
    a2.failed(new Error("worker did not report physical stop"))
    expect(b2.retire()).toEqual({ kind: "debt" })
    expect(rt.snapshot().debtBytes).toBe(bytes(64 * PAGE_BYTES + 2 * controlQuotaBytes))
  })
})

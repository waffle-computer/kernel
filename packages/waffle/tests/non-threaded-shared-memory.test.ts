import { afterEach, describe, expect, test } from "bun:test"
import {
  bytes,
  declareSharedMemoryPlatform,
  PAGE_BYTES,
  pages,
  SharedMemoryAdmissionError,
  SharedMemoryLedger,
  type RuntimeReservations,
} from "../memory/reservations.js"
import {
  PROGRAM_MAX_MEMORY_PAGES,
  SHARED_MEMORY_MAX_PAGES,
  THREAD_DEFAULT_MEMORY_PAGES,
} from "../memory/shared-memory-limits.js"
import { inspectSharedMemorySource } from "../memory/declarations.js"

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
  /** The type of `wasi_thread_start`, as a number of `types`. */
  readonly threadStartType?: number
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
  const funcTypes = options.threadStart ? [0, options.threadStartType ?? 1] : [0]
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
      // Larger ones get 256 MiB when their initial memory fits in that.
      [false, 2, 4097, 4096],
      [true, 2, 4097, 4096],
      [true, 2, 65536, 4096],
      [false, 4096, 65536, 4096],
      [true, 4096, 16384, 4096],
      // Initial memory above 256 MiB keeps the declared maximum, up to the 3.75 GiB ceiling.
      [false, 4097, 4097, 4097],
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

  test("a program that starts no thread may export wasi_thread_start, with its type only", () => {
    const memoryImport = { flags: SHARED_WITH_MAX, initial: 1, maximum: 4 }
    expect(
      inspectSharedMemorySource(buildModuleBytes({ memoryImport, threadStart: true })),
    ).toEqual({
      initialPages: pages(1),
      actualMaximumPages: pages(4),
      sourceMaximumPages: pages(4),
      threaded: false,
    })
    expect(() =>
      inspectSharedMemorySource(
        buildModuleBytes({ memoryImport, threadStart: true, threadStartType: 0 }),
      ),
    ).toThrow(/Unsupported non-threaded shared-memory/)
  })

  test("rejects unshared, unbounded or defined-memory shapes", () => {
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

    expect(
      inspectSharedMemorySource(
        buildModuleBytes({
          memoryImport: { flags: UNSHARED_NO_MAX, initial: 1 },
        }),
      ),
    ).toBeUndefined()
  })
})

describe("SharedGuestBacking lifecycle: full max charge, exec seal, waffle-fs mapper join", () => {
  const webkitBounded = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(32 * 1024 ** 2),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  })
  const owner = { directory: "shm-test", pid: 7, generation: 1 }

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
})

/** A start that is given up in the middle, with real tables. The disk Worker, the program Workers and the browser's locks are played. */
import { WorkerJobs } from "../worker-jobs.ts"
import { diskLost } from "../audit/handles.ts"
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { DISK_OWNER, HOME } from "../../../kernel/tables/layout.ts"
import { Durable, Head, PAGE } from "../../../kernel/tables/store.ts"
import { formatFiles, loseDisk } from "../core.ts"
import { type KernelLayout, kernelLayout } from "../../../kernel/tables/memory.ts"
import { ROOT_INO } from "../../../kernel/tables/files.ts"
import { makeBell } from "../../../kernel/lane/layout.ts"
import { makeAdapted } from "../../../kernel/late/adapted.ts"
import { makeVouched } from "../../../kernel/late/vouched.ts"
import type { StartMachine } from "../../../kernel/page/api/page.ts"
import { createRuntime } from "../../../kernel/page/api/start.ts"
import { CountedMemory } from "../../../kernel/page/memory/counted-memory.ts"
import { PAGE_BYTES } from "../../../memory/wasm-pages.ts"
import { System, type SystemOptions } from "../../../kernel/page/system.ts"
import { bytes, declareSharedMemoryPlatform } from "../../../memory/platform.ts"
import { SharedMemoryAdmissionError, SharedMemoryLedger } from "../../../memory/reservations.ts"
import { lifeLock } from "../../../store/disk/disk-watch.ts"
import { swapGlobalWorker, useGlobalWorkerRestore } from "../../helpers/test-worker.ts"
import type { Locks } from "../../../store/disk/web-locks.ts"
import { memoryFor as memoryOf } from "./api/memory.ts"
import { BROKEN, noteBroken, uncaughtIn } from "./broken-note.ts"
import { PlayedLocks, PlayedWorker, playNoPrograms } from "./played.ts"
import { besideOf, chosenCore, workerOf } from "./systems.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

/** Those that the page has started for programs. */
const workers: PlayedWorker[] = []
class StartedWorker extends PlayedWorker {
  constructor() {
    super()
    workers.push(this)
  }
}
useGlobalWorkerRestore(afterEach)
let restore = (): void => {}
beforeEach(() => {
  workers.length = 0
  restore = playNoPrograms()
  swapGlobalWorker(StartedWorker)
})
afterEach(() => restore())

/** So long nothing happens by itself. */
const QUIET_MS = 20
/** Longer than a system waits for a lock that nobody gives back. */
const PATIENT_MS = 15_000
const STUCK = 99
/** Of the files. One that has them all needs a disk Worker. */
const PAGES = 512
const ENDED = "the disk Worker has ended"

/** A start that waits for its first program Worker, which says nothing. */
async function waitingStart(options: Partial<SystemOptions> = {}, durable = Durable.NO) {
  const locks = new PlayedLocks()
  const life = Promise.withResolvers<void>()
  let words: Int32Array = new Int32Array()
  let at: KernelLayout = kernelLayout({})
  const booting = System.boot({
    ...chosenCore,
    volume: "one",
    ...options,
    locks,
    startDisk: async (setup) => {
      ;({ at } = setup)
      formatFiles(setup.memory, at, durable)
      words = new Int32Array(setup.memory, at.base * Int32Array.BYTES_PER_ELEMENT)
      void locks.request(lifeLock(setup.life), {}, () => life.promise)
      return new PlayedWorker() as unknown as Worker
    },
  })
  const answer = booting.then(
    () => "started",
    (error: Error) => error.message,
  )
  while (workers.length === 0) await Bun.sleep(1)
  expect(await Promise.race([answer, Bun.sleep(QUIET_MS)])).toBeUndefined()
  return { answer, words, at, endDisk: life.resolve }
}

test("a start whose first Worker never speaks ends with its disk Worker, and nothing of it is left", async () => {
  const { answer, endDisk } = await waitingStart()
  endDisk()
  expect(await answer).toBe(ENDED)
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([true])
})

test("a system that was given up in its start starts no other Worker", async () => {
  const { answer, endDisk } = await waitingStart({ warm: 2 })
  endDisk()
  expect(await answer).toBe(ENDED)
  // Its word was on the way when it was ended.
  workers[0]!.onmessage!({ data: { ready: true } })
  await Bun.sleep(QUIET_MS)
  expect(workers).toHaveLength(1)
})

test(
  "a start ends with its disk Worker also when another Worker was ended while it had the lock",
  async () => {
    const { answer, words, endDisk } = await waitingStart()
    Atomics.store(words, Head.LOCK, STUCK)
    endDisk()
    expect(await answer).toBe(ENDED)
    expect(workers.map(({ isEnded }) => isEnded)).toEqual([true])
  },
  PATIENT_MS,
)

/** Who waits for the disk Worker tells of its loss, and so does the start that fails. */
const TELLERS = 2
test.each([
  { when: "right after that was told", isAtOnce: true, reason: BROKEN },
  { when: "while its end waits for the lock", isAtOnce: false, reason: ENDED },
])(
  "a start has lost its disk Worker, and a broken table is found $when: the app hears that once, and nobody else does",
  async ({ isAtOnce, reason }) => {
    const told: string[] = []
    let losses = 0
    const note = (): void => noteBroken({ words: new Int32Array(words.buffer) })
    const { answer, words, at, endDisk } = await waitingStart(
      {
        onError: (error) => told.push(String(error)),
        onLost: () => void (++losses === TELLERS && isAtOnce && note()),
      },
      Durable.DISK,
    )
    Atomics.store(words, Head.LOCK, STUCK)
    // Its last breath.
    loseDisk(words, at, DISK_OWNER + 1)
    const uncaught = await uncaughtIn(async () => {
      endDisk()
      await Bun.sleep(QUIET_MS)
      if (!isAtOnce) note()
      expect(await answer).toBe(reason)
    })
    expect({ uncaught, told, losses }).toEqual({
      uncaught: [],
      told: [`Error: ${BROKEN}`],
      losses: TELLERS,
    })
  },
)

test("a runtime whose tables are broken before the disk is open ends itself, and its app hears it once", async () => {
  const told: string[] = []
  const failure = async (work: Promise<unknown>): Promise<string> => work.then(String, String)
  const start: StartMachine = async (_options, onError, { onBroken, signal }) => {
    await System.boot({
      ...chosenCore,
      volume: "one",
      locks: new PlayedLocks(),
      onError,
      onBroken,
      signal,
      // The Worker finds it while it brings the first names.
      startDisk: async ({ memory }) => {
        noteBroken({ words: new Int32Array(memory) })
        throw new Error("unreachable")
      },
    })
    throw new Error("the start goes on")
  }
  const uncaught = await uncaughtIn(async () => {
    const runtime = createRuntime({ onError: (error) => told.push(String(error)) }, start)
    try {
      expect(await failure(runtime.filesystem.ready())).toBe(`Error: ${BROKEN}`)
      expect(runtime.disposed).toBe(true)
      expect(await failure(runtime.filesystem.sync())).toBe(`Error: ${BROKEN}`)
    } finally {
      expect(await failure(runtime.dispose())).toBe(`Error: ${BROKEN}`)
    }
  })
  expect({ told, uncaught, workers }).toEqual({
    told: [`Error: ${BROKEN}`],
    uncaught: [],
    workers: [],
  })
})

/** A page without a volume that needs its disk Worker, which has not answered yet. */
async function needingWorker(options: Partial<SystemOptions> = {}): Promise<System> {
  const booting = System.boot({ ...chosenCore, locks: new PlayedLocks(), pages: PAGES, ...options })
  while (workers.length === 0) await Bun.sleep(1)
  workers[0]!.onmessage!({ data: { ready: true } })
  const system = await booting
  besideOf(system).root.put("/large", new Uint8Array((PAGES / 2) * PAGE))
  while (workers.length === 1) await Bun.sleep(1)
  return system
}
test("a page without a volume that is given up while its disk Worker starts makes no other one", async () => {
  const system = await needingWorker()
  const stopped = system.stop()
  await Bun.sleep(QUIET_MS)
  // It says so because the lock of the page is free.
  workers[1]!.onmessage!({ data: { otherLocks: true } })
  await stopped
  await Bun.sleep(QUIET_MS)
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([true, true])
})
test("a page without a volume loses nothing when the script of its disk Worker doesn't load, and asks for it again", async () => {
  const told: unknown[] = []
  const system = await needingWorker({ onError: (error) => told.push(error) })
  workers[1]!.onerror!({ message: "" })
  await until(() => workers.length === 3)
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([false, true, false])
  expect(told.map(String).join()).toContain("disk Worker")
  expect(diskLost(system.files)).toBe(false)
  besideOf(system).root.put("/small", new Uint8Array(1))
  await system.stop()
  expect(told).toHaveLength(1)
})

const DASH = { id: "dash", path: "/usr/bin/dash", aliases: [] }
const DASH_BYTES = 5000
const until = async (isTrue: () => boolean): Promise<void> => {
  while (!isTrue()) await Bun.sleep(1)
}
/** Memory for the tables, and `more` bytes for the programs. */
function memoryFor(more: number) {
  const shared = [memoryOf(kernelLayout()).memory, makeVouched(), makeAdapted(), makeBell()]
  const tables = shared.reduce((sum, { byteLength }) => sum + byteLength, 0)
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(tables + more),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
  })
  const ledger = new SharedMemoryLedger(platform)
  const reserved = (): number => ledger.snapshot().reservedBytes
  return { counted: () => new CountedMemory(ledger.openRuntime(platform)), reserved }
}
test("a start without memory for its programs gives back what it had for the tables, so the next one is refused for the same", async () => {
  const fetches = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (url: unknown) =>
        String(url).endsWith("manifest.json")
          ? Response.json({ programs: [DASH] })
          : new Response(new Uint8Array(DASH_BYTES)),
      { preconnect: () => {} },
    ),
  )
  const { counted, reserved } = memoryFor(DASH_BYTES - 1)
  const starting = (): Promise<unknown> =>
    System.boot({ ...chosenCore, locks: new PlayedLocks(), counted: counted() }).catch(
      (error: unknown) => error,
    )
  for (let start = 0; start < 2; start++) {
    expect(await starting()).toBeInstanceOf(SharedMemoryAdmissionError)
    // Not much later: what nobody knows any more is given back too, whenever the engine finds it.
    await Bun.sleep(QUIET_MS)
    expect(reserved()).toBe(0)
  }
  fetches.mockRestore()
})
test("a start without room for what tells the Workers how much they may have gives all back", async () => {
  const { counted, reserved } = memoryFor(-1)
  const booting = System.boot({ ...chosenCore, locks: new PlayedLocks(), counted: counted() })
  const refused = await booting.catch((error: unknown) => error)
  expect(refused).toBeInstanceOf(SharedMemoryAdmissionError)
  await until(() => reserved() === 0)
})
test("a start that ends before the browser gave the page its lock leaves none", async () => {
  const slowMs = 5
  const locks = new PlayedLocks(slowMs)
  const { counted, reserved } = memoryFor(0)
  const stop = new AbortController()
  const booting = System.boot({
    ...chosenCore,
    locks,
    counted: counted(),
    signal: stop.signal,
  }).catch(String)
  await until(() => reserved() > 0)
  stop.abort("not now")
  expect(await booting).toBe("not now")
  await until(() => reserved() === 0)
  await Bun.sleep(4 * slowMs)
  expect(Array.from(locks.held)).toEqual([])
})
test("a start whose locks the browser refuses says so once, and gives its memory back", async () => {
  const unheard: unknown[] = []
  const hear = (reason: unknown): void => void unheard.push(reason)
  process.on("unhandledRejection", hear)
  const refused = new DOMException("this page may have no locks", "SecurityError")
  const locks: Locks = { request: () => Promise.reject(refused) }
  const { counted, reserved } = memoryFor(0)
  const word = await System.boot({ ...chosenCore, locks, counted: counted() }).catch(
    (error: unknown) => error,
  )
  expect(word).toBe(refused)
  await Bun.sleep(QUIET_MS)
  process.off("unhandledRejection", hear)
  expect({ unheard, reserved: reserved() }).toEqual({ unheard: [], reserved: 0 })
})

/** One whose first Worker is there. */
async function startedSystem(options: Partial<SystemOptions> = {}): Promise<System> {
  const booting = System.boot({ ...chosenCore, locks: new PlayedLocks(), ...options })
  await until(() => workers.length > 0)
  workers[0]!.onmessage!({ data: { ready: true } })
  return booting
}
test("the running page changes its allowance even inside a page change", async () => {
  const counted = memoryFor(100 * PAGE_BYTES).counted()
  const system = await startedSystem({ counted })
  const { kernel, core } = system
  const publish = core && spyOn(core.needed, "limitMemories")
  try {
    const initial = kernel.memoryLeft(0)
    expect(Number.isFinite(initial)).toBe(true)
    expect(initial).toBeGreaterThan(0)
    kernel.mutex.take()
    try {
      const release = counted.add(PAGE_BYTES)
      expect(kernel.memoryLeft(0)).toBe(initial - 1)
      release()
      expect(kernel.memoryLeft(0)).toBe(initial)
    } finally {
      kernel.mutex.drop()
    }
    if (publish) expect(publish).toHaveBeenCalledTimes(2)
  } finally {
    publish?.mockRestore()
    await system.stop()
  }
})
test("a Worker that asks for a file while the system ends starts no download", async () => {
  const wanted: string[] = []
  const name = async (path: string): Promise<void> => void wanted.push(path)
  const system = await startedSystem({ supplier: { name } })
  const { memory, at, files } = system
  const words = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  const asked = { slot: 1, ino: ROOT_INO, what: files.identityOf(ROOT_INO), name: "late" }
  // Somebody is in the middle of a change, so the Workers are still there for a moment.
  Atomics.store(words, Head.LOCK, STUCK)
  const stopping = system.stop()
  workers[0]!.onmessage!({ data: { asked } })
  await Bun.sleep(QUIET_MS)
  Atomics.store(words, Head.LOCK, 0)
  await stopping
  expect(wanted).toEqual([])
})
test("a system ends its Workers also when it can't end its programs in the tables", async () => {
  const system = await startedSystem()
  const broken = new Error("the tables are broken")
  spyOn(system.kernel, "dismissAll").mockImplementation(() => {
    throw broken
  })
  expect(await system.stop().catch((error: unknown) => error)).toBe(broken)
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([true])
})
test("a Worker that can't be told what to do is ended, and its number is free again", async () => {
  const failures: unknown[] = []
  const system = await startedSystem({ workers: 2, onError: (error) => failures.push(error) })
  const noMemory = new RangeError("out of memory")
  const telling = spyOn(PlayedWorker.prototype, "postMessage").mockImplementation(() => {
    throw noMemory
  })
  const asking = workerOf(system, HOME)
  const jobs = new WorkerJobs(asking)
  jobs.setSpare(true)
  jobs.demandWorker()
  await until(() => failures.length > 0)
  telling.mockRestore()
  jobs.setSpare(false)
  expect(failures).toEqual([noMemory])
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([false, true])
  expect(Array.from(system.remotes.keys())).toEqual([HOME])
  await system.stop()
})

test("a Worker that asks for the tool for `fork` while it is being ended starts no download", async () => {
  const told: unknown[] = []
  const system = await startedSystem({ onError: (error) => told.push(error) })
  const [first] = workers
  const burial = system.kill(0)
  expect(first!.isEnded).toBe(false)
  first!.onmessage!({ data: { forkFile: 1 } })
  await burial
  await Bun.sleep(QUIET_MS)
  // This site has no such file, so a download would have failed by now.
  expect(told).toEqual([])
  await system.stop()
})

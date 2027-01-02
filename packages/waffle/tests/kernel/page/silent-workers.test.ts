/** A start whose server or Workers stay silent. The tables are real, and all Workers, locks and answers of the server are played. */
import { compileFrom, stream } from "../../../kernel/page/api/catalog/stream.ts"
import { compilePrepared } from "../../../kernel/worker/compile.ts"
import { build } from "../worker/module.ts"
import { WorkerJobs } from "../worker-jobs.ts"
import { diskLost } from "../audit/handles.ts"
import { afterAll, afterEach, beforeEach, expect, type Mock, spyOn, test } from "bun:test"
import { CORE_FILE } from "../../../kernel/core/source.ts"
import { Park } from "../../../kernel/page/api/life/options.ts"
import { Parking, Sight } from "../../../kernel/page/api/life/parking.ts"
import { Eyes } from "./api/life/tools.ts"
import type { DiskSetup } from "../../../kernel/page/disk-messages.ts"
import { CountedMemory } from "../../../kernel/page/memory/counted-memory.ts"
import { Saving } from "../../../kernel/page/own/files/saving.ts"
import { STORE_OWNER } from "../../../kernel/page/disk-sleep.ts"
import { System, type SystemOptions } from "../../../kernel/page/system.ts"
import type { WorkerSetup } from "../../../kernel/worker/start/join.ts"
import { defaultSharedMemoryPlatform } from "../../../memory/platform.ts"
import { SharedMemoryLedger } from "../../../memory/reservations.ts"
import { Errno, type VfsErrnoError } from "../../../vfs/errno.ts"
import { OwnerLossReason } from "../../../vfs/runtime-error.ts"
import { lifeLock } from "../../../store/disk/disk-watch.ts"
import { DISK_OWNER, HOME } from "../../../kernel/tables/layout.ts"
import { Durable, Head, LOCK_OWNER, PAGE } from "../../../kernel/tables/store.ts"
import { formatFiles, loseDisk } from "../core.ts"
import { sourceOf } from "../core/source.ts"
import { PlayedLocks, PlayedWorker } from "./played.ts"
import { besideOf, chosenCore, workerOf } from "./systems.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

/** The first Worker has so long, and the one after it twice. */
const LIMIT_MS = 40
/** So long nothing happens by itself. */
const QUIET_MS = 20
/** Much longer than the ten seconds that a system waits for a lock that nobody gives back. */
const PATIENT_MS = 60_000
const STUCK = 99
/** Of the files. One that has them all needs a disk Worker. */
const PAGES = 512
const TRIES = 3
const READY = { ready: true }
const GO_AHEAD = { goAhead: true }

/** Keeps what the page has told it. */
class ToldWorker extends PlayedWorker {
  readonly told: unknown[] = []
  override postMessage(message?: unknown): void {
    super.postMessage(message)
    this.told.push(message)
  }
  says(data: unknown): void {
    this.onmessage!({ data })
  }
}
const workers: ToldWorker[] = []
const disks: ToldWorker[] = []
const startIn = (list: ToldWorker[]) => (): Worker => {
  const worker = new ToldWorker()
  list.push(worker)
  return worker as unknown as Worker
}
/** Waits for the one that the page starts as number `count`. */
async function started(list: readonly ToldWorker[], count: number): Promise<ToldWorker> {
  while (list.length < count) await Bun.sleep(1)
  return list[count - 1]!
}
const endedOf = (list: readonly ToldWorker[]): boolean[] => list.map(({ isEnded }) => isEnded)

let fetches: Mock<typeof fetch>
const answerWith = (answer: () => Promise<Response>): typeof fetch =>
  Object.assign(answer, { preconnect: () => {} })
let errors: Mock<typeof console.error>
let locks: PlayedLocks
beforeEach(() => {
  workers.length = disks.length = 0
  locks = new PlayedLocks()
  fetches = spyOn(globalThis, "fetch").mockImplementation(
    answerWith(async () => Response.json({ programs: [] })),
  )
  // There is no database here that would tell when the site is cleared.
  errors = spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => {
  fetches.mockRestore()
  errors.mockRestore()
})

// Keep local file I/O outside the short clock for a silent Worker. The silent-core case supplies its own source.
const { core } = chosenCore
const address = core.addressOf(CORE_FILE)
const ready = await core.getModule(address)
const boot = (options: Partial<SystemOptions> = {}): Promise<System> =>
  System.boot({
    core: {
      ...core,
      getModule: async (file) => (file === address ? ready : core.getModule(file)),
    },
    locks,
    startLimit: { limitMs: LIMIT_MS },
    // Nobody saves anything here.
    saveLimitMs: QUIET_MS,
    sources: { program: startIn(workers), disk: startIn(disks) },
    ...options,
  })
const wordOf = (booting: Promise<System>): Promise<string> =>
  booting.then(
    () => "started",
    (error: Error) => error.message,
  )

test("a first Worker that stays silent is ended, and the start goes on with another one", async () => {
  const booting = boot()
  const next = await started(workers, 2)
  expect(endedOf(workers)).toEqual([true, false])
  next.says(READY)
  const system = await booting
  expect(Array.from(system.remotes.values(), ({ works }) => works)).toEqual([true])
  await system.stop()
})
test("a Worker that was ended because it was silent may not begin later", async () => {
  const booting = boot()
  const next = await started(workers, 2)
  const setups = workers.map(({ told }) => (told[0] as { setup: WorkerSetup }).setup)
  next.says(READY)
  const system = await booting
  expect(setups.map(({ number }) => number)).toEqual([HOME, HOME])
  const isAllowed = ({ number, birth }: WorkerSetup): boolean =>
    workerOf(system, number).isAllowed(birth)
  expect(setups.map(isAllowed)).toEqual([false, true])
  await system.stop()
})
test("nobody gets the number of a silent Worker before the browser says that it is gone", async () => {
  const booting = boot()
  const slow = await started(workers, 1)
  const { setup } = slow.told[0] as { setup: WorkerSetup }
  const gone = Promise.withResolvers<void>()
  // It began in the last moment.
  void locks.request(setup.lockName, {}, () => gone.promise)
  while (!slow.isEnded) await Bun.sleep(1)
  await Bun.sleep(QUIET_MS)
  expect(workers).toHaveLength(1)
  gone.resolve()
  ;(await started(workers, 2)).says(READY)
  await (await booting).stop()
})
test("a start ends when the second Worker stays silent too, and says so", async () => {
  expect(await wordOf(boot())).toBe("nothing came from Worker 0 for 0.08 s")
  expect(endedOf(workers)).toEqual([true, true])
})
/** What the start says when a silent Worker's end can't be waited for either. */
const NO_END = "Worker 0 stayed silent, and its end could not be waited for"
test("a start ends when the browser never says that a silent Worker is gone, and nobody gets its number", async () => {
  const booting = boot()
  const { setup } = (await started(workers, 1)).told[0] as { setup: WorkerSetup }
  void locks.request(setup.lockName, {}, () => new Promise(() => {}))
  expect(await wordOf(booting)).toBe(NO_END)
  expect(endedOf(workers)).toEqual([true])
})
test(
  "a start ends when nobody gives the store's lock back while its first Worker is silent, and asks for it no more",
  async () => {
    const { startDisk, stick, end } = mounted()
    const booting = boot({ volume: "one", startDisk })
    await started(workers, 1)
    stick()
    expect(await wordOf(booting)).toBe(NO_END)
    expect(endedOf(workers)).toEqual([true])
    end()
    await untilQuiet()
  },
  PATIENT_MS,
)
test("a later Worker that stays silent is ended, and the next one that programs ask for has longer", async () => {
  const failures: unknown[] = []
  const booting = boot({ workers: 2, onError: (error) => failures.push(error) })
  const first = await started(workers, 1)
  first.says(READY)
  const system = await booting
  const clocks = spyOn(globalThis, "setInterval")
  const asking = workerOf(system, HOME)
  const jobs = new WorkerJobs(asking)
  jobs.setSpare(true)
  jobs.demandWorker()
  const next = await started(workers, 4)
  const looks = new Set(clocks.mock.calls.map(([, ms]) => ms))
  clocks.mockRestore()
  expect(endedOf(workers)).toEqual([false, true, true, false])
  // Each start is looked at equally often.
  const [short] = looks
  expect(Array.from(looks)).toEqual([1, 2, 4].map((times) => short! * times))
  expect(failures.map(String)).toEqual(["Error: nothing came from Worker 1 for 0.04 s"])
  next.says(READY)
  while (system.added.length === 0) await Bun.sleep(1)
  expect(Array.from(system.remotes.keys())).toEqual([HOME, 1])
  await system.stop()
})
test("a start that nobody waits for any more leaves no clock behind", async () => {
  const [clocks, stops] = [spyOn(globalThis, "setInterval"), spyOn(globalThis, "clearInterval")]
  const over = new AbortController()
  const word = wordOf(boot({ signal: over.signal, startLimit: { limitMs: PATIENT_MS } }))
  await started(workers, 1)
  over.abort(new Error("not now"))
  expect(await word).toBe("not now")
  await Bun.sleep(QUIET_MS)
  const made = clocks.mock.results.map(({ value }) => value as unknown)
  const stopped = new Set(stops.mock.calls.map(([clock]) => clock as unknown))
  clocks.mockRestore()
  stops.mockRestore()
  expect(made.length).toBeGreaterThan(0)
  // `toEqual` takes any two clocks for the same.
  expect(made.filter((clock) => !stopped.has(clock)).length).toBe(0)
  expect(endedOf(workers)).toEqual([true])
})

test("a server that stays silent ends the start before there is any Worker", async () => {
  fetches.mockImplementation(answerWith(() => new Promise(() => {})))
  const error = await boot().catch((reason: unknown) => reason)
  expect(error).toMatchObject({
    name: "RuntimeFileError",
    url: "file:///programs/manifest.json",
    reason: "unreachable",
    cause: { message: "nothing came from the server for 0.04 s" },
  })
  expect([workers, disks]).toEqual([[], []])
})

test("a core that never comes ends the start too, and leaves no memory behind", async () => {
  const platform = defaultSharedMemoryPlatform
  const ledger = new SharedMemoryLedger(platform)
  const counted = new CountedMemory(ledger.openRuntime(platform))
  const error = await boot({ counted, core: sourceOf(() => new Promise(() => {})) }).catch(
    (reason: unknown) => reason,
  )
  expect(error).toMatchObject({
    name: "RuntimeFileError",
    url: `file:///${CORE_FILE}`,
    reason: "unreachable",
  })
  expect(workers).toEqual([])
  while (ledger.snapshot().reservedBytes > 0) await Bun.sleep(1)
})

/** The disk Worker takes its lock, says so, and has it until the test ends it. */
function lives(disk: ToldWorker): { readonly setup: DiskSetup; readonly end: () => void } {
  const setup = disk.told[0] as DiskSetup
  const { promise, resolve } = Promise.withResolvers<void>()
  const lockName = lifeLock(setup.life)
  void locks.request(lockName, {}, () => promise)
  disk.says({ here: true, lockName })
  return { setup, end: resolve }
}
test("a disk Worker that stays silent is replaced, and never hears that it may touch the store", async () => {
  const booting = boot({ volume: "one" })
  const disk = await started(disks, 2)
  expect(endedOf(disks)).toEqual([true, false])
  const { setup, end } = lives(disk)
  // Another page has the volume for longer than a silent Worker would get.
  await Bun.sleep(4 * LIMIT_MS)
  expect(disks.map(({ told }) => told.slice(1))).toEqual([[], [GO_AHEAD]])
  formatFiles(setup.memory, setup.at, Durable.NO)
  disk.says({ ready: 1, lostSince: undefined })
  ;(await started(workers, 1)).says(READY)
  const system = await booting
  expect(disk.isEnded).toBe(false)
  end()
  await system.stop()
})
/** A system without a volume whose files need the disk Worker. */
async function needingDisk(options: Partial<SystemOptions> = {}): Promise<System> {
  const booting = boot({ pages: PAGES, ...options })
  ;(await started(workers, 1)).says(READY)
  const system = await booting
  expect(disks).toEqual([])
  besideOf(system).root.put("/large", new Uint8Array((PAGES / 2) * PAGE))
  return system
}
test("a silent Worker for files in memory is replaced too, and never hears that it may touch the store", async () => {
  const system = await needingDisk()
  const disk = await started(disks, 2)
  expect(endedOf(disks)).toEqual([true, false])
  const { end } = lives(disk)
  await Bun.sleep(4 * LIMIT_MS)
  expect(disks.map(({ told }) => told.slice(1))).toEqual([[], [GO_AHEAD]])
  disk.says({ ready: 1, lostSince: undefined })
  await system.stop()
  end()
  // It was ready in the same moment.
  await system.diskLost
  expect(endedOf(disks)).toEqual([true, true])
})
test.each([
  ["still starts", undefined],
  ["is ready in the same moment", { ready: 0, lostSince: undefined }],
])(
  "a Worker for files in memory that %s keeps running at the end until it has given the lock back",
  async (_, answer) => {
    const system = await needingDisk()
    const disk = await started(disks, 1)
    const { end } = lives(disk)
    while (disk.told.length < 2) await Bun.sleep(1)
    const { w } = system.files
    Atomics.store(w, Head.LOCK, STORE_OWNER)
    if (answer) disk.says(answer)
    const stopping = system.stop()
    await Bun.sleep(QUIET_MS)
    expect(disk.isEnded).toBe(false)
    Atomics.store(w, Head.LOCK, 0)
    expect(await stopping).toBe(true)
    expect([system.isCutShort, disk.isEnded, disks.length]).toEqual([false, true, 1])
    end()
    await system.diskLost
  },
)
test.each([
  ["still starts", undefined],
  ["keeps the files", { ready: 0, lostSince: undefined }],
])(
  "the browser ends a Worker for files in memory that %s and has the lock, while the system ends: the page takes the lock back",
  async (_, answer) => {
    const told: unknown[] = []
    const system = await needingDisk({ onError: (error) => told.push(error) })
    const disk = await started(disks, 1)
    const { end } = lives(disk)
    while (disk.told.length < 2) await Bun.sleep(1)
    if (answer) disk.says(answer)
    await Bun.sleep(1)
    const { w } = system.files
    Atomics.store(w, Head.LOCK, STORE_OWNER)
    const stopping = system.stop()
    end()
    expect(await stopping).toBe(true)
    await system.diskLost
    expect([system.isCutShort, Atomics.load(w, Head.LOCK), told]).toEqual([false, 0, []])
  },
)
test("nobody hears of a Worker for files in memory that can't start once the system ends", async () => {
  const told: unknown[] = []
  const system = await needingDisk({ onError: (error) => told.push(error) })
  const disk = await started(disks, 1)
  const { w } = system.files
  Atomics.store(w, Head.LOCK, STUCK)
  const stopping = system.stop()
  disk.onerror!({ message: "its script did not load" })
  // The end still waits for the lock.
  await Bun.sleep(QUIET_MS)
  Atomics.store(w, Head.LOCK, 0)
  await stopping
  await system.diskLost
  expect([told, disks.length]).toEqual([[], 1])
})
test("a Worker that is being ended has the lock when its system ends: the page gets it once that Worker is gone", async () => {
  const booting = boot()
  const worker = await started(workers, 1)
  const { setup } = worker.told[0] as { setup: WorkerSetup }
  const gone = Promise.withResolvers<void>()
  void locks.request(setup.lockName, {}, () => gone.promise)
  worker.says(READY)
  const system = await booting
  const { w } = system.files
  Atomics.store(w, Head.LOCK, HOME + 1)
  const ending = system.kill(HOME)
  const stopping = system.stop()
  while (!worker.isEnded) await Bun.sleep(1)
  expect(Atomics.load(w, Head.LOCK) & LOCK_OWNER).toBe(HOME + 1)
  gone.resolve()
  await Promise.all([ending, stopping])
  expect(system.isCutShort).toBe(false)
})
const SAID = "it could not go on"
test.each([
  ["has ended", { ready: 0, lostSince: undefined }, "The files in memory are lost"],
  ["fails after it may touch the store", { trouble: { errno: Errno.EIO, message: SAID } }, SAID],
])("a page without a volume loses its files when their Worker %s", async (_, answer, message) => {
  const told: unknown[] = []
  const system = await needingDisk({ onError: (error) => told.push(error) })
  const disk = await started(disks, 1)
  const { end } = lives(disk)
  while (disk.told.length < 2) await Bun.sleep(1)
  disk.says(answer)
  await Bun.sleep(1)
  end()
  await system.diskLost
  expect(told.map(String).join()).toContain(message)
  expect(diskLost(system.files)).toBe(true)
  const saving = new Saving(system.files, { admitSaving: (work) => work() })
  expect(await saving.all().catch((error: VfsErrnoError) => error.errno)).toBe(Errno.EIO)
  await system.stop()
  expect([told.length, disks.length]).toEqual([1, 1])
})
test("a disk Worker that ends while it waits for the volume ends the start, as a failure of the storage", async () => {
  const booting = boot({ volume: "one" })
  booting.catch(() => {})
  const disk = await started(disks, 1)
  const { end } = lives(disk)
  await Bun.sleep(QUIET_MS)
  end()
  await expect(booting).rejects.toMatchObject({
    name: "VfsErrnoError",
    errno: Errno.EIO,
    message: "the disk Worker has ended",
  })
  expect(endedOf(disks)).toEqual([true])
})
test("a disk Worker that ends after it has mounted the volume ends the start, and nobody waits for its last save", async () => {
  const word = wordOf(boot({ volume: "one", saveLimitMs: 4 * PATIENT_MS }))
  const disk = await started(disks, 1)
  const { setup, end } = lives(disk)
  formatFiles(setup.memory, setup.at, Durable.NO)
  disk.says({ ready: 1, lostSince: undefined })
  await started(workers, 1)
  end()
  expect(await word).toBe("the disk Worker has ended")
  expect([endedOf(disks), endedOf(workers)]).toEqual([[true], [true]])
})
/** A volume that somebody else has mounted. `stick`: somebody takes the store's lock, and never gives it back. */
function mounted(isStuck = false) {
  const { promise, resolve } = Promise.withResolvers<void>()
  let words = new Int32Array(new SharedArrayBuffer(0))
  const stick = (): void => void Atomics.store(words, Head.LOCK, STUCK)
  // As the disk Worker marks its end. Its Web Lock goes later.
  let lose = (): void => {}
  const startDisk = async ({ memory, at, life }: DiskSetup): Promise<Worker> => {
    void locks.request(lifeLock(life), {}, () => promise)
    formatFiles(memory, at, Durable.NO)
    words = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
    if (isStuck) stick()
    lose = () => {
      words[Head.DURABLE] = Durable.DISK
      loseDisk(words, at, DISK_OWNER + 1)
    }
    return new ToldWorker() as unknown as Worker
  }
  return { startDisk, stick, end: resolve, lose: () => lose() }
}
test.each([
  ["and its Worker is silent", false, "nothing came from Worker 0 for 0.08 s"],
  ["and nobody gives the lock back", true, NO_END],
])(
  "a start that fails after its disk Worker has marked its end %s tells of the loss",
  async (_, isStuck, word) => {
    const told: unknown[] = []
    const { startDisk, lose, stick, end } = mounted()
    const booting = boot({ volume: "one", startDisk, onLost: (loss) => told.push(loss) })
    await started(workers, 1)
    lose()
    if (isStuck) stick()
    expect(await wordOf(booting)).toBe(word)
    // The browser says so too.
    end()
    await untilQuiet()
    expect(told).toMatchObject([{ reason: OwnerLossReason.Fault }])
  },
  PATIENT_MS,
)
/** Whoever asks for the lock again and again needs a timer for each time. */
async function untilQuiet(): Promise<void> {
  const timers = spyOn(globalThis, "setTimeout")
  try {
    for (let before = -1; before !== timers.mock.calls.length;) {
      before = timers.mock.calls.length
      // Without a timer that counts.
      const end = performance.now() + QUIET_MS
      while (performance.now() < end) await new Promise(setImmediate)
    }
  } finally {
    timers.mockRestore()
  }
}
test(
  "a start ends when nobody gets at the store that was mounted",
  async () => {
    const { startDisk } = mounted(true)
    expect(await wordOf(boot({ volume: "one", startDisk }))).toBe(
      "nothing came from the disk for 0.04 s",
    )
    expect(workers).toEqual([])
  },
  PATIENT_MS,
)
test(
  "an app that tries again and again with a disk that nobody gets at keeps the memory of none of these starts",
  async () => {
    const platform = defaultSharedMemoryPlatform
    const ledger = new SharedMemoryLedger(platform)
    const tables: WeakRef<SharedArrayBuffer>[] = []
    const tryIt = async (): Promise<void> => {
      const { startDisk, end } = mounted(true)
      const counted = new CountedMemory(ledger.openRuntime(platform))
      const booting = boot({
        volume: "one",
        counted,
        startDisk: (setup) => (tables.push(new WeakRef(setup.memory)), startDisk(setup)),
      })
      expect(await wordOf(booting)).toBe("nothing came from the disk for 0.04 s")
      end()
    }
    for (let tries = 0; tries < TRIES; tries++) await tryIt()
    while (ledger.snapshot().reservedBytes > 0) await Bun.sleep(1)
    // The engine may take a number on its stack for the address of the last one.
    while (tables.filter((memory) => memory.deref()).length > 1) {
      await Bun.sleep(1)
      Bun.gc(true)
    }
    expect(tables).toHaveLength(TRIES)
  },
  PATIENT_MS,
)
test("a system with a volume that ends while somebody keeps the lock says that not everything is saved", async () => {
  const { startDisk, stick, end } = mounted()
  const booting = boot({ volume: "one", startDisk })
  ;(await started(workers, 1)).says(READY)
  const system = await booting
  const eyes = new Eyes()
  const parking = new Parking(eyes, Park.Hidden, "one")
  parking.opened({ files: system.files })
  try {
    stick()
    parking.end(false)
    const stopped = system.stop()
    eyes.see(Sight.Hidden)
    eyes.see(Sight.Visible)
    expect(await stopped).toBe(false)
    expect(system.isCutShort).toBe(true)
    expect(system.saveFailure).toContain("Changes since the last completed save are lost.")
  } finally {
    parking.stop()
    end()
  }
})

test("ending the Worker compiling a stream rejects its call and closes the source", async () => {
  const booting = boot({ startLimit: { limitMs: PATIENT_MS } })
  const worker = await started(workers, 1)
  worker.says(READY)
  const system = await booting
  const cancelled = Promise.withResolvers<void>()
  const body = new ReadableStream<Uint8Array>({ cancel: () => cancelled.resolve() })
  const output = { bytes: 8, sha256: "0".repeat(64) }
  try {
    const compiling = stream(
      system.compiler,
      new Response(body),
      output,
      new AbortController().signal,
      "/tool",
    ).catch(String)
    expect(worker.asked.at(-1)?.op).toBe("compileStream")
    await system.kill(HOME)
    expect(await compiling).toContain("Worker 0 was ended")
    await cancelled.promise
  } finally {
    await system.stop()
  }
})

test("a later Worker gets the numbered module after older files have been evicted", async () => {
  const booting = boot({ workers: 2, startLimit: { limitMs: PATIENT_MS } })
  const first = await started(workers, 1)
  first.says(READY)
  const system = await booting
  try {
    const source = build({ functions: [{ export: "_start", code: [] }], pages: 1 })
    const compiled = await compilePrepared(source)
    const program = { ...compiled, id: 0 }
    system.compiler.share(program)
    expect(first.told).toContainEqual({ compiled: program })
    const files = 40
    for (let i = 0; i < files; i++) first.says({ compiledFile: { key: String(i), compiled } })
    const joining = system.start(HOME + 1)
    const second = await started(workers, 2)
    const { setup } = second.told[0] as { setup: WorkerSetup }
    second.says(READY)
    await joining
    expect(setup.knownFiles.length).toBeLessThan(files)
    expect(setup.known).toEqual([program])
  } finally {
    await system.stop()
  }
})

test.each([1, 2])(
  "a streamed load retries once after losing its compiler with %i Workers",
  async (count) => {
    const booting = boot({ workers: count, startLimit: { limitMs: PATIENT_MS }, onError: () => {} })
    const first = await started(workers, 1)
    first.says(READY)
    const system = await booting
    try {
      if (count === 2) {
        const joining = system.start(HOME + 1)
        ;(await started(workers, 2)).says(READY)
        await joining
      }
      let loads = 0
      const load = async () => {
        loads++
        return new Uint8Array(8)
      }
      const output = { bytes: 8, sha256: "0".repeat(64) }
      const compiled = compileFrom(
        system.compiler,
        load,
        "/tool",
        output,
        new AbortController().signal,
      )
      while (!first.asked.length) await Bun.sleep(1)
      first.vanish()
      const second = await started(workers, 2)
      if (count === 1) second.says(READY)
      while (!second.asked.length) await Bun.sleep(1)
      const source = build({ functions: [{ export: "_start", code: [] }], pages: 1 })
      const value = await compilePrepared(source)
      second.says({ id: second.asked[0]!.id, value })
      expect(await compiled).toBe(value)
      expect(loads).toBe(2)
    } finally {
      await system.stop()
    }
  },
)

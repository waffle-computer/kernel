/** The Workers that begin before the page can speak to them. The tables are real, and all Workers, locks and answers of the server are played. */
import { afterAll, afterEach, beforeEach, expect, type Mock, spyOn, test } from "bun:test"
import { addedTo } from "../../../kernel/core-install.ts"
import { SystemImage } from "../../../kernel/late/system-image.ts"
import { type PageView, Sight } from "../../../kernel/page/api/life/parking.ts"
import type { StartMachine } from "../../../kernel/page/api/page.ts"
import { createRuntime, startWith } from "../../../kernel/page/api/start.ts"
import { AREA } from "../../../kernel/core/area.ts"
import { areaOf, tableBytes } from "../../../kernel/core/tables.ts"
import type { DiskSetup } from "../../../kernel/page/disk-messages.ts"
import { CountedMemory } from "../../../kernel/page/memory/counted-memory.ts"
import { makeBell } from "../../../kernel/lane/layout.ts"
import { bytes, declareSharedMemoryPlatform } from "../../../memory/platform.ts"
import { SharedMemoryAdmissionError, SharedMemoryLedger } from "../../../memory/reservations.ts"
import { DiskAccess } from "../../../kernel/page/own/disk-access.ts"
import { FirstWorkers } from "../../../kernel/page/first-workers.ts"
import { sourcesOf } from "../../../kernel/page/sources.ts"
import { System } from "../../../kernel/page/system.ts"
import { packedProblem } from "../../../kernel/worker/packed.ts"
import type { RuntimeOptions } from "../../../runtime.ts"
import type { Locks } from "../../../store/disk/web-locks.ts"
import { lifeLock } from "../../../store/disk/disk-watch.ts"
import { VfsErrorCode } from "../../../vfs/shared/error-code.ts"
import { swapGlobalWorker, useGlobalWorkerRestore } from "../../helpers/test-worker.ts"
import { TABLES_VERSION } from "../../../kernel/tables-version.ts"
import { AREAS, Core, modulesFor } from "../core/builds.ts"
import { coreFile, isInRust } from "../core/files.ts"
import { DISK_OWNER, Durable, formatFiles, kernelLayout } from "../core.ts"
import { PlayedLocks, PlayedWorker, playNoPrograms, playSite } from "./played.ts"
import { chosenCore } from "./systems.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

const FILES = "/"
const { program, disk: diskSource } = sourcesOf(FILES)
const PROGRAM = String(program)
const DISK = String(diskSource)
const SHORT_MS = 20
const SAVED: RuntimeOptions = {
  filesystem: { storage: "opfs", name: "one", shutdownTimeoutMs: SHORT_MS },
}
const READY = { ready: true }

/** Keeps where it is from and what the page has told it. */
class StartedWorker extends PlayedWorker {
  readonly told: unknown[] = []
  readonly linked: unknown[] = []
  refuseModule = false
  delayEnd = false
  waitForRoot?: Promise<void>
  private looking = false
  private readonly gone = Promise.withResolvers<void>()
  constructor(readonly from: string) {
    super()
    workers.push(this)
  }
  override postMessage(message?: unknown): void {
    super.postMessage(message)
    if (typeof message === "object" && message !== null && "look" in message) {
      this.looking = true
      void this.look(String(message.look))
      return
    }
    if (typeof message === "object" && message !== null && "prepare" in message) {
      if (this.refuseModule) throw new DOMException("cannot copy the module", "DataCloneError")
      this.linked.push(message.prepare)
      return
    }
    this.told.push(message)
  }
  private async look(name: string): Promise<void> {
    await this.waitForRoot
    if (this.isEnded) return
    await locks.request(lifeLock(name), {}, () => {
      this.dispatchEvent(new MessageEvent("message", { data: { waiting: true } }))
      return this.gone.promise
    })
  }
  override terminate(): void {
    super.terminate()
    if (!this.delayEnd) this.release()
  }
  release(): void {
    this.gone.resolve()
  }
  says(data: unknown): void {
    this.onmessage!({ data })
  }
  /** As the browser says it when there is no script. Answers whether the page's own `onerror` is told too. */
  fails(): boolean {
    const event = new Event("error", { cancelable: true })
    this.dispatchEvent(event)
    this.onerror?.({ message: "" })
    return !event.defaultPrevented
  }
  /** A disk Worker has a lock as long as it lives, and says that it is there. */
  lives(): DiskSetup {
    const setup = this.told[0] as DiskSetup
    if (!this.looking) void locks.request(lifeLock(setup.life), {}, () => this.gone.promise)
    this.says({ here: true })
    return setup
  }
  mounts(): void {
    const { memory, at } = this.told[0] as DiskSetup
    formatFiles(memory, at, Durable.NO)
    this.says({ ready: 1, lostSince: undefined })
  }
}
const workers: StartedWorker[] = []
const from = (source: string): StartedWorker[] => workers.filter((worker) => worker.from === source)
const endedOf = (source: string): boolean[] => from(source).map(({ isEnded }) => isEnded)
const until = async (isTrue: () => boolean): Promise<void> => {
  while (!isTrue()) await Bun.sleep(1)
}
/** Waits until the page has spoken to number `count` of them. */
async function told(source: string, count = 1): Promise<StartedWorker> {
  await until(() => (from(source)[count - 1]?.told.length ?? 0) > 0)
  return from(source)[count - 1]!
}

let locks: PlayedLocks
let endSite = (): void => {}
let errors: Mock<typeof console.error>
const ends: (() => Promise<void>)[] = []
useGlobalWorkerRestore(afterEach)
beforeEach(() => {
  workers.length = 0
  locks = new PlayedLocks()
  swapGlobalWorker(StartedWorker)
  endSite = playNoPrograms()
  // There is no database here that would tell when the site is cleared.
  errors = spyOn(console, "error").mockImplementation(() => {})
})
afterEach(async () => {
  for (const end of ends.splice(0)) await end().catch(() => {})
  endSite()
  errors.mockRestore()
})

/** As `own/machine.ts`, but with played locks. */
const startMachine: StartMachine = async (_options, onError, life) => {
  const { plan, signal, tellStage, memory, lastCalls, makeWorker } = life
  const system = await System.boot({
    ...chosenCore,
    sources: plan.sources,
    makeWorker,
    getManifest: life.getManifest,
    volume: plan.volume,
    patience: plan,
    saveLimitMs: plan.shutdownTimeoutMs,
    counted: memory,
    lastCalls,
    tellStage,
    signal,
    onError,
    locks,
  })
  const { kernel, files } = system
  return {
    kernel,
    files,
    image: new SystemImage(system.image),
    watches: () => addedTo(kernel).watches,
    bring: (...file) => system.pending.bringContents(...file),
    placeCopies: (...given) => system.forkFiles.place(...given),
    serveGraphics: () => {},
    dropGraphics: () => {},
    compileAhead: (path) => system.compileAhead(path),
    remember: (program) => system.remembered?.note([program]),
    openLanes: () => system.openLanes(),
    packedProblem,
    stop: () => system.stop(),
  }
}
type Loaded = { readonly startMachine: StartMachine }
const loadNow = (): Promise<Loaded> => Promise.resolve({ startMachine })
const early = startWith(loadNow)
/** The start without any Worker ahead. */
const late: StartMachine = (options, onError, life, supplies) =>
  startMachine(options, onError, life, supplies)

function begin(options: RuntimeOptions = SAVED, start: StartMachine = early, view?: PageView) {
  const runtime = createRuntime({ files: FILES, ...options }, start, view)
  ends.push(() => runtime.dispose())
  const word = runtime.filesystem.ready().then(
    () => "ready",
    (error: Error) => error.message,
  )
  return { runtime, word }
}
/** Its last step is the first program Worker's word. */
async function finish(count = 1): Promise<void> {
  const program = await told(PROGRAM, count)
  program.says(READY)
}

test("both Workers begin before the page has loaded what starts them, and the start uses these two", async () => {
  const loading = Promise.withResolvers<Loaded>()
  const { word } = begin(
    SAVED,
    startWith(() => loading.promise),
  )
  expect(workers.map((worker) => worker.from)).toEqual([DISK, PROGRAM])
  loading.resolve({ startMachine })
  const disk = await told(DISK)
  const { core, at } = disk.lives()
  if (disk.linked.length) expect(disk.linked).toEqual([core])
  // What this one does in the tables, it does in the language of the programs' Workers. There is room for that.
  expect(core !== undefined).toBe(isInRust())
  if (core) expect(areaOf(core, at, DISK_OWNER)).toHaveLength(AREA.BYTES)
  disk.mounts()
  await finish()
  expect(await word).toBe("ready")
  expect(workers.map(({ from: source, isEnded }) => [source, isEnded])).toEqual([
    [DISK, false],
    [PROGRAM, false],
  ])
})
test.skipIf(!isInRust())("only a waiting disk Worker gets the core before its setup", async () => {
  const first = new FirstWorkers()
  first.begin(diskSource)
  const disk = from(DISK)[0]!
  const at = kernelLayout()
  const modules = (await modulesFor(Core.RUST, coreFile, at))!
  const setup = { version: TABLES_VERSION, at, prepare: modules }
  const { access, send } = first.make.prepareDisk!(
    diskSource,
    (worker) => new DiskAccess(worker, "first", locks),
  )!
  expect(await access.allowed).toBe(true)
  expect(send(setup)).toBe(true)
  expect(disk.linked).toEqual([modules])
  expect(disk.told.length).toBe(0)
  first.end()
  expect(disk.isEnded).toBe(true)
  expect(send(setup)).toBe(false)
  expect(disk.linked).toHaveLength(1)
  expect(from(DISK)).toHaveLength(1)
})

test.skipIf(!isInRust())("a failed early send replaces only the disk Worker", async () => {
  const first = new FirstWorkers()
  first.begin(diskSource)
  first.begin(program)
  const disk = from(DISK)[0]!
  disk.refuseModule = true
  const at = kernelLayout()
  const modules = (await modulesFor(Core.RUST, coreFile, at))!
  const { access, send } = first.make.prepareDisk!(
    diskSource,
    (worker) => new DiskAccess(worker, "first", locks),
  )!
  expect(await access.allowed).toBe(true)
  expect(send({ version: TABLES_VERSION, at, prepare: modules })).toBe(false)
  const next = first.make(diskSource)
  expect(endedOf(DISK)).toEqual([true, false])
  expect(endedOf(PROGRAM)).toEqual([false])
  first.end()
  next.terminate()
})

function blockedStart(budget: number) {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(budget),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
  })
  const ledger = new SharedMemoryLedger(platform)
  const counted = new CountedMemory(ledger.openRuntime(platform))
  const first = new FirstWorkers()
  first.begin(diskSource)
  const disk = from(DISK)[0]!
  const files = Promise.withResolvers<never>()
  const start = System.boot({
    ...chosenCore,
    volume: "saved",
    name: "first",
    locks,
    counted,
    makeWorker: first.make,
    firstPrograms: () => files.promise,
  }).finally(first.end)
  return { disk, files, start, ledger, platform }
}

const tableSize = tableBytes(kernelLayout(), AREAS)
const budget = tableSize + makeBell().byteLength
test.skipIf(!isInRust())("a disk never gets a bell that would exceed the budget", async () => {
  const { disk, start, ledger } = blockedStart(tableSize)
  await expect(start).rejects.toBeInstanceOf(SharedMemoryAdmissionError)
  expect(disk.linked.length).toBe(0)
  expect(ledger.snapshot().reservedBytes).toBe(0)
})

async function failedDownload(discarded: boolean): Promise<void> {
  const { disk, files, start, ledger, platform } = blockedStart(budget)
  const next = new CountedMemory(ledger.openRuntime(platform))
  disk.delayEnd = true
  try {
    await until(() => disk.linked.length > 0)
    expect(ledger.snapshot().reservedBytes).toBe(budget)
    if (discarded) disk.fails()
    const missing = new Error("a missing program")
    files.reject(missing)
    await expect(start).rejects.toBe(missing)
    expect(disk.isEnded).toBe(true)
    expect(() => next.add(budget)).toThrow(SharedMemoryAdmissionError)
    disk.release()
    await until(() => ledger.snapshot().reservedBytes === 0)
    next.add(budget)
    expect(ledger.snapshot().reservedBytes).toBe(budget)
  } finally {
    disk.release()
    next.end()
  }
}
const diskCase = test.skipIf(!isInRust())
diskCase("a rejected download keeps the tables charged until the first disk ends", () =>
  failedDownload(false),
)
diskCase("a discarded first disk keeps its charge until it actually ends", () =>
  failedDownload(true),
)

diskCase(
  "a slow first disk gets no shared memory with ordinary setup before its lock",
  async () => {
    const root = Promise.withResolvers<void>()
    const { runtime, word } = begin()
    const disk = from(DISK)[0]!
    disk.waitForRoot = root.promise
    await until(() => disk.onmessage !== null)
    expect(disk.linked.length).toBe(0)
    expect(disk.told.length).toBe(0)
    await runtime.dispose().catch(() => {})
    root.resolve()
    expect(await word).toBe("Runtime is disposed")
    expect(disk.isEnded).toBe(true)
    expect(locks.held.size).toBe(0)
  },
)

diskCase("giving up the first disk discards a late lifetime check", async () => {
  const checking = Promise.withResolvers<LockOptions>()
  const finish = Promise.withResolvers<void>()
  const held: Locks = {
    async request<T>(
      _name: string,
      how: LockOptions,
      use: (lock: Lock | null) => T,
    ): Promise<Awaited<T>> {
      checking.resolve(how)
      await finish.promise
      return await use(null)
    },
  }
  const first = new FirstWorkers()
  first.begin(diskSource)
  const { access } = first.make.prepareDisk!(
    diskSource,
    (worker) => new DiskAccess(worker, "first", held),
  )!
  expect(await checking.promise).toEqual({ mode: "shared", ifAvailable: true })
  first.end()
  await expect(access.allowed).rejects.toMatchObject({ name: "AbortError" })
  finish.resolve()
  expect(access.confirmed).toBe(false)
})

test("files in memory need no disk Worker, so none begins", async () => {
  const { word } = begin({})
  await finish()
  expect(await word).toBe("ready")
  expect(workers.map((worker) => worker.from)).toEqual([PROGRAM])
})

/** What happens until the end comes, and each step goes on from the one before. */
const STEPS: readonly (readonly [string, (loaded: () => void, sent: () => void) => unknown])[] = [
  ["at once", () => {}],
  ["while the page loads what starts the Workers", () => Bun.sleep(1)],
  ["while the server sends no programs", (loaded) => (loaded(), Bun.sleep(1))],
  ["while the disk Worker is silent", async (_, sent) => (sent(), await told(DISK))],
  ["while the disk Worker waits for the volume", async () => (await told(DISK)).lives()],
  [
    "while the program Worker is silent",
    async () => ((await told(DISK)).mounts(), await told(PROGRAM)),
  ],
  ["when it is ready", () => finish()],
]
test.each(STEPS.map(([name], at) => [name, at] as const))(
  "a runtime that ends %s leaves no Worker behind",
  async (_, last) => {
    const loading = Promise.withResolvers<Loaded>()
    const sending = Promise.withResolvers<Response>()
    endSite()
    endSite = playSite(() => sending.promise)
    const { runtime, word } = begin(
      SAVED,
      startWith(() => loading.promise),
    )
    const loaded = (): void => loading.resolve({ startMachine })
    const sent = (): void => sending.resolve(Response.json({ programs: [] }))
    for (const [, step] of STEPS.slice(0, last + 1)) await step(loaded, sent)
    const isReady = last === STEPS.length - 1
    if (isReady) expect(await word).toBe("ready")
    // Nobody saves anything here, and an end that has lost something says so.
    await runtime.dispose().catch(() => {})
    if (!isReady) expect(await word).toBe("Runtime is disposed")
    expect([endedOf(DISK), endedOf(PROGRAM)]).toEqual([[true], [true]])
    expect(Array.from(locks.held)).toEqual([])
  },
)

const LEFT = "The page was hidden while its persistent filesystem was opening"
const neverLoaded = startWith(() => new Promise<Loaded>(() => {}))
test.each([
  ["while it loads what starts the Workers", neverLoaded, () => Bun.sleep(1)],
  ["while the disk Worker waits for the volume", early, async () => (await told(DISK)).lives()],
] as const)(
  "a page that is left %s ends its program Worker in the same turn, because the browser may stop it then",
  async (_, start, step) => {
    let see: (sight: Sight) => void = () => {}
    const view: PageView = {
      isHidden: () => false,
      isStoppedWhenHidden: () => true,
      listen: (listener) => ((see = listener), () => {}),
    }
    const { word } = begin(SAVED, start, view)
    await step()
    expect(endedOf(PROGRAM)).toEqual([false])
    see(Sight.Left)
    expect(endedOf(PROGRAM)).toEqual([true])
    expect(await word).toBe(LEFT)
    expect([endedOf(DISK), endedOf(PROGRAM)]).toEqual([[true], [true]])
  },
)
test("an app's function that answers no Worker ends the start, and no Worker stays behind", async () => {
  const wrong: Record<string, unknown> = { ...SAVED, workers: { program: () => Promise.resolve() } }
  const { runtime, word } = begin(wrong)
  expect(await word).not.toBe("ready")
  expect(endedOf(DISK)).toEqual([true])
  await runtime.dispose()
  const { word: next } = begin()
  const disk = await told(DISK, 2)
  disk.lives()
  disk.mounts()
  await finish()
  expect(await next).toBe("ready")
})

/** What the start says when neither the first Worker from there nor any other one loads. */
async function wordWithout(source: string, start: StartMachine): Promise<string> {
  const { runtime, word } = begin(SAVED, start)
  // Nobody listens to the one that has begun already.
  const isTold = from(source).map((worker) => worker.fails())
  expect(isTold).toEqual(start === early ? [false] : [])
  if (source === PROGRAM) {
    const disk = await told(DISK)
    disk.lives()
    disk.mounts()
  }
  const next = await told(source, isTold.length + 1)
  expect(next.fails()).toBe(true)
  const said = await word
  await runtime.dispose().catch(() => {})
  expect(workers.filter(({ isEnded }) => !isEnded)).toEqual([])
  workers.length = 0
  return said
}
test.each([DISK, PROGRAM])(
  "a Worker that fails before anybody listens: the start says that %s is missing, as it always did",
  async (source) => {
    const said = await wordWithout(source, early)
    expect(said).toContain(`cannot load ${source}. The app has to serve it.`)
    expect(await wordWithout(source, late)).toBe(said)
  },
)
test("a Worker that failed once is made again, and the start goes on", async () => {
  const { word } = begin({})
  from(PROGRAM)[0]!.fails()
  await finish(2)
  expect(await word).toBe("ready")
  expect(endedOf(PROGRAM)).toEqual([true, false])
})

const TAKEN = "Workspace is open in another owner"
test("a start that is refused because another tab has the volume leaves no Worker behind", async () => {
  const { word } = begin()
  const disk = await told(DISK)
  disk.lives()
  expect(endedOf(PROGRAM)).toEqual([false])
  disk.says({ trouble: { code: VfsErrorCode.WorkspaceBusy, message: TAKEN } })
  expect(await word).toBe(TAKEN)
  expect([endedOf(DISK), endedOf(PROGRAM)]).toEqual([[true], [true]])
})
test("a start that waits for another tab keeps no program Worker, and makes one when it goes on", async () => {
  const { word } = begin({ ...SAVED, workspaceOwnership: { onBusy: "wait" } })
  const disk = await told(DISK)
  disk.lives()
  disk.says({ stage: "lock-waiting" })
  await until(() => from(PROGRAM)[0]!.isEnded)
  expect(from(PROGRAM)).toHaveLength(1)
  disk.mounts()
  await finish(2)
  expect(await word).toBe("ready")
  expect([endedOf(DISK), endedOf(PROGRAM)]).toEqual([[false], [true, false]])
})

test("a start that is over before it begins makes no Worker", async () => {
  const reason = new Error("closed the window")
  const { word } = begin({ ...SAVED, workspaceOwnership: { signal: AbortSignal.abort(reason) } })
  expect(await word).toBe(reason.message)
  const wrong: Record<string, unknown> = { ...SAVED, sharedMemory: {} }
  await Promise.all(ends.splice(0).map((end) => end().catch(() => {})))
  expect(() => createRuntime(wrong, early, undefined)).toThrow(/memory/i)
  expect(workers).toEqual([])
})
test("an app that makes its Workers itself is asked for one at a time, and hears its own error", () => {
  const first = new FirstWorkers()
  let asked = 0
  const failing = (): Worker => {
    throw new Error(`no Worker number ${++asked}`)
  }
  first.begin(failing)
  expect(() => first.make(failing)).toThrow("no Worker number 2")
  const make = (): Worker => new Worker(`own ${++asked}`)
  first.begin(make)
  const [one, two] = [first.make(make), first.make(make)]
  expect(workers.map((worker) => worker.from)).toEqual(["own 3", "own 4"])
  expect(one).not.toBe(two)
  first.end()
  expect(workers.map(({ isEnded }) => isEnded)).toEqual([false, false])
})

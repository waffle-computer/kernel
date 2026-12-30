/** What a start does while its programs come, when the core is in Rust. The server, the browser's locks and the Workers are played. */
import { afterAll, afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test"
import { type CoreModules, RustCore } from "../../../kernel/core/core.ts"
import { PageInRust } from "../../../kernel/core/page-in-rust.ts"
import { type CoreSource, wordsOf } from "../../../kernel/core/source.ts"
import { CountedMemory } from "../../../kernel/page/memory/counted-memory.ts"
import { System, type SystemOptions } from "../../../kernel/page/system.ts"
import { bytes, declareSharedMemoryPlatform } from "../../../memory/platform.ts"
import { SharedMemoryAdmissionError, SharedMemoryLedger } from "../../../memory/reservations.ts"
import { lifeLock } from "../../../store/disk/disk-watch.ts"
import type { Locks } from "../../../store/disk/web-locks.ts"
import { swapGlobalWorker, useGlobalWorkerRestore } from "../../helpers/test-worker.ts"
import { Durable, Head } from "../../../kernel/tables/store.ts"
import { formatFiles, type Kernel } from "../core.ts"
import { buildOf, Core } from "../core/builds.ts"
import { coreFile, isInRust } from "../core/files.ts"
import { chooseForFile } from "../scene.ts"
import { PlayedLocks, PlayedWorker } from "./played.ts"
import { chosenCore } from "./systems.ts"

await chooseForFile(afterAll)

const Step = {
  MANIFEST: "manifest.json",
  MODULE: "the module is there",
  COMPILE: "a small module is compiled",
  TABLES: "the tables are made",
  CORE: "the page has its core",
  BESIDE: "the page has what makes its calls",
  LOCK: "the lock is asked for",
  GRANT: "the lock is given",
  DISK: "the disk Worker starts",
} as const
const PROGRAMS = ["dash", "ls"]
const FILES = PROGRAMS.map((id) => `${id}.wasm`)
const LIST = {
  programs: PROGRAMS.map((id) => ({ id, path: `/usr/bin/${id}`, aliases: [] })),
}
const TABLES = [Step.COMPILE, Step.COMPILE, Step.TABLES]
/** A module with nothing in it. */
const EMPTY = Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0)
const MUCH = 2 ** 30

const steps: string[] = []
/** What the page has said about trouble that didn't end the start, and what nobody has heard. */
const troubles: unknown[] = []
const unheard: unknown[] = []
const answers = new Map<string, PromiseWithResolvers<Response>>()
const workers: PlayedWorker[] = []
class StartedWorker extends PlayedWorker {
  constructor() {
    super()
    workers.push(this)
  }
}
const hear = (reason: unknown): void => void unheard.push(reason)
/** Whatever needs no answer from outside has happened then. */
const turn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve))
const until = async (isTrue: () => boolean): Promise<void> => {
  while (!isTrue()) await Bun.sleep(1)
}
const answer = (file: string, response: Response): void => answers.get(file)!.resolve(response)
const failureOf = (start: Promise<unknown>): Promise<unknown> =>
  start.then(
    () => "started",
    (error: unknown) => error,
  )

let fetches: Mock<typeof fetch>
let compiles: Mock<typeof WebAssembly.compile>
const { compile, Memory } = WebAssembly
/** No other memory is made here. */
class NotedMemory extends Memory {
  constructor(asked: WebAssembly.MemoryDescriptor) {
    super(asked)
    steps.push(Step.TABLES)
  }
}
useGlobalWorkerRestore(afterEach)
beforeEach(() => {
  steps.length = troubles.length = unheard.length = workers.length = 0
  answers.clear()
  swapGlobalWorker(StartedWorker)
  process.on("unhandledRejection", hear)
  const played = (address: unknown): Promise<Response> => {
    const file = String(address).split("/").at(-1)!
    const response = Promise.withResolvers<Response>()
    steps.push(file)
    answers.set(file, response)
    return response.promise
  }
  fetches = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(played, { preconnect: () => {} }),
  )
  WebAssembly.Memory = NotedMemory
  compiles = spyOn(WebAssembly, "compile").mockImplementation(((source: BufferSource) => {
    steps.push(Step.COMPILE)
    return compile(source)
  }) as typeof compile)
})
afterEach(() => {
  fetches.mockRestore()
  compiles.mockRestore()
  WebAssembly.Memory = Memory
  process.off("unhandledRejection", hear)
})

class NotedCore extends RustCore {
  override beside(...how: Parameters<RustCore["beside"]>): ReturnType<RustCore["beside"]> {
    const made = super.beside(...how)
    steps.push(Step.BESIDE)
    return made
  }
}
const noInstance = new Error("no instance today")
const notedPage = (isBroken: boolean): typeof PageInRust =>
  class extends PageInRust {
    constructor(kernel: Kernel, modules: CoreModules, onError: (error: unknown) => void) {
      super(kernel, modules, onError, () => {
        const core = new NotedCore(modules, kernel)
        steps.push(Step.CORE)
        if (isBroken) throw noInstance
        return core
      })
    }
  }

interface Played extends Pick<SystemOptions, "counted" | "signal"> {
  /** The page can't make its instance. */
  readonly isBroken?: boolean
  readonly memoryOnly?: boolean
  readonly opening?: Promise<void>
}
/** One start. Its module and its lock come when the test says so. */
function begin({ isBroken = false, memoryOnly, opening, ...options }: Played = {}) {
  const core = chosenCore.core!
  const module = Promise.withResolvers<WebAssembly.Module>()
  const lock = Promise.withResolvers<void>()
  /** The disk Worker lives until this is resolved. */
  const life = Promise.withResolvers<void>()
  const played = new PlayedLocks()
  /** The tables of the start, as soon as there are some. */
  let words: Int32Array = new Int32Array()
  /** Settled when nothing more is made for the core. */
  let loaded: Promise<unknown> = Promise.resolve()
  const locks: Locks = {
    request(name, how, use) {
      steps.push(Step.LOCK)
      return lock.promise.then(() => played.request(name, how, use))
    },
  }
  const source: CoreSource = {
    ...core,
    PageInRust: notedPage(isBroken),
    getModule: async () => ({ module: module.promise }),
    loadModules(...how) {
      const loading = core.loadModules(...how).then((modules) => {
        const [, { base }] = how
        words = new Int32Array(wordsOf(modules), base * Int32Array.BYTES_PER_ELEMENT)
        return modules
      })
      loaded = failureOf(loading)
      return loading
    },
  }
  const start = failureOf(
    System.boot({
      ...options,
      core: source,
      locks,
      ...(memoryOnly ? {} : { volume: "one" }),
      onError: (error) => troubles.push(error),
      startDisk: async ({ memory, at, life: name }) => {
        steps.push(Step.DISK)
        await opening
        void played.request(lifeLock(name), {}, () => life.promise)
        formatFiles(memory, at, Durable.NO)
        return new PlayedWorker() as unknown as Worker
      },
    }),
  )
  return {
    start,
    module,
    refuseLock: lock.reject,
    endDisk: life.resolve,
    words: () => words,
    held: played.held,
    async giveModule() {
      steps.push(Step.MODULE)
      module.resolve(kernelModule)
      await turn()
    },
    giveLock() {
      steps.push(Step.GRANT)
      lock.resolve()
    },
    /** All that the start still does for its core. */
    async whenLoaded() {
      await loaded
      await turn()
    },
  }
}
const kernelModule = isInRust()
  ? await WebAssembly.compile(await buildOf(Core.RUST, coreFile)("kernel.wasm"))
  : await WebAssembly.compile(EMPTY)
/** The page has asked for its programs, and none has come. */
async function askedForPrograms(): Promise<void> {
  await until(() => steps.includes(Step.MANIFEST))
  answer(Step.MANIFEST, Response.json(LIST))
  await until(() => FILES.every((file) => steps.includes(file)))
}
const givePrograms = (): void => {
  for (const file of FILES) answer(file, new Response(EMPTY))
}

describe.if(isInRust())("with the core in Rust", () => {
  test("the page builds its instance while the disk opens", async () => {
    const opening = Promise.withResolvers<void>()
    const { start, giveModule, giveLock, endDisk, words, whenLoaded } = begin({
      opening: opening.promise,
    })
    await until(() => steps.length > 0)
    await giveModule()
    await askedForPrograms()
    await whenLoaded()
    const early = [Step.MANIFEST, Step.MODULE, ...FILES].concat(TABLES)
    expect(steps).toEqual(early)
    expect(words()[Head.PAGES]).toBe(0)
    givePrograms()
    await until(() => steps.includes(Step.LOCK))
    giveLock()
    await until(() => steps.includes(Step.DISK))
    const during = steps.slice()
    opening.resolve()
    await until(() => workers.length > 0)
    endDisk()
    expect(String(await start)).toContain("the disk Worker has ended")
    expect(during).toEqual(early.concat(Step.LOCK, Step.GRANT, Step.DISK, Step.CORE, Step.BESIDE))
    expect(steps.filter((step) => step === Step.CORE)).toHaveLength(1)
    expect({ troubles, unheard }).toEqual({ troubles: [], unheard: [] })
  })
  test("without a volume the page still makes its instance while programs download", async () => {
    const { start, giveModule, whenLoaded } = begin({ memoryOnly: true })
    await askedForPrograms()
    await giveModule()
    await whenLoaded()
    expect(steps.slice(-2)).toEqual([Step.CORE, Step.BESIDE])
    answer(FILES[0]!, new Response("", { status: 503 }))
    await expect(start).resolves.toMatchObject({ status: 503 })
    expect(steps).not.toContain(Step.DISK)
  })
  test("a core that can't be loaded ends the start before the list is there", async () => {
    const { start, module } = begin()
    const refused = new Error("no core today")
    module.reject(refused)
    expect(await start).toBe(refused)
    expect(steps).toEqual([Step.MANIFEST])
  })
  test("a core with nothing in it ends the start while the programs come", async () => {
    const empty = await compile(EMPTY)
    const { start, module } = begin()
    module.resolve(empty)
    await askedForPrograms()
    expect(await start).toMatchObject({
      name: "RuntimeFileError",
      reason: "other-version",
      url: "file:///kernel.wasm",
      cause: expect.any(WebAssembly.LinkError),
    })
    expect(steps).toEqual([Step.MANIFEST, ...FILES])
  })
  test("without a list the start ends, and nothing is made for it", async () => {
    const { start, giveModule } = begin()
    await until(() => steps.length > 0)
    await giveModule()
    answer(Step.MANIFEST, new Response("", { status: 503 }))
    expect(await start).toMatchObject({ name: "RuntimeFileError", status: 503 })
    await turn()
    expect({ steps, unheard }).toEqual({ steps: [Step.MANIFEST, Step.MODULE], unheard: [] })
  })

  const stop = new Error("the page has something better to do")
  test.each([
    [
      "that is given up",
      (waiting: AbortController) => waiting.abort(stop),
      (failure: unknown) => expect(failure).toBe(stop),
    ],
    [
      "without one of its programs",
      () => answer(FILES[0]!, new Response("", { status: 503 })),
      (failure: unknown) => expect(failure).toMatchObject({ status: 503 }),
    ],
  ])(
    "a start %s makes no tables from a module that comes later, and says nothing more",
    async (_, end, isRight) => {
      const waiting = new AbortController()
      const { start, giveModule, whenLoaded } = begin({ signal: waiting.signal, isBroken: true })
      await askedForPrograms()
      end(waiting)
      isRight(await start)
      await giveModule()
      await whenLoaded()
      expect(steps).toEqual([Step.MANIFEST, ...FILES, Step.MODULE, Step.COMPILE, Step.COMPILE])
      expect({ troubles, unheard }).toEqual({ troubles: [], unheard: [] })
    },
  )
  test("a start that gets no lock never makes a page instance", async () => {
    const { start, giveModule, refuseLock } = begin({ isBroken: true })
    await askedForPrograms()
    await giveModule()
    await until(() => steps.includes(Step.TABLES))
    givePrograms()
    await until(() => steps.includes(Step.LOCK))
    const refused = new DOMException("this page may have no locks", "SecurityError")
    refuseLock(refused)
    expect(await start).toBe(refused)
    expect(steps).not.toContain(Step.CORE)
    await turn()
    expect({ troubles, unheard }).toEqual({ troubles: [], unheard: [] })
  })
  test("a page that couldn't make its instance says so once it needs it", async () => {
    const opening = Promise.withResolvers<void>()
    const { start, giveModule, giveLock, endDisk, held } = begin({
      isBroken: true,
      opening: opening.promise,
    })
    await askedForPrograms()
    await giveModule()
    await until(() => steps.includes(Step.TABLES))
    expect(troubles).toEqual([])
    givePrograms()
    giveLock()
    await until(() => steps.includes(Step.DISK))
    expect(steps).toContain(Step.CORE)
    expect(troubles).toEqual([])
    opening.resolve()
    await until(() => troubles.length > 0)
    expect(troubles[0]).toBe(noInstance)
    endDisk()
    await start
    await turn()
    expect(held.size).toBe(0)
    expect(unheard).toEqual([])
  })

  test.each([false, true])(
    "an open failure releases the page lock, even if the instance also failed (%s)",
    async (isBroken) => {
      const opening = Promise.withResolvers<void>()
      const { start, giveModule, giveLock, held } = begin({ isBroken, opening: opening.promise })
      await askedForPrograms()
      await giveModule()
      givePrograms()
      giveLock()
      await until(() => steps.includes(Step.DISK))
      expect(steps).toContain(Step.CORE)
      expect(held.size).toBeGreaterThan(0)
      const refused = new Error("cannot open the volume")
      opening.reject(refused)
      expect(await start).toBe(refused)
      await turn()
      expect(held.size).toBe(0)
      expect({ workers, troubles, unheard }).toEqual({ workers: [], troubles: [], unheard: [] })
    },
  )

  /** Memory of which the page may have so much. */
  function memoryOf(budget: number) {
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(budget),
      counts: { fixedBuffer: false, sharedMemory: true, privateMemory: false },
    })
    const ledger = new SharedMemoryLedger(platform)
    const reserved = (): number => ledger.snapshot().reservedBytes
    return { counted: new CountedMemory(ledger.openRuntime(platform)), reserved }
  }
  test("a page that may not have the tables makes none", async () => {
    const { counted, reserved } = memoryOf(1)
    const { start, giveModule } = begin({ counted })
    await askedForPrograms()
    await giveModule()
    expect(await start).toBeInstanceOf(SharedMemoryAdmissionError)
    await turn()
    expect(steps).not.toContain(Step.TABLES)
    expect(reserved()).toBe(0)
  })
  test("the tables count from before the programs are there, and no more once the start has failed", async () => {
    const { counted, reserved } = memoryOf(MUCH)
    const { start, giveModule, words, whenLoaded } = begin({ counted })
    await askedForPrograms()
    expect(reserved()).toBe(0)
    await giveModule()
    await whenLoaded()
    expect(reserved()).toBe(words().buffer.byteLength)
    answer(FILES[0]!, new Response("", { status: 503 }))
    expect(await start).toMatchObject({ status: 503 })
    expect(reserved()).toBe(0)
  })
})

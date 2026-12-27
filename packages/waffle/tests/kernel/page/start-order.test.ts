/** What a start does while its programs come, when the core is in Rust. The server, the browser's locks and the Workers are played. */
import { afterAll, afterEach, beforeEach, expect, type Mock, spyOn, test } from "bun:test"
import { type CoreModules, RustCore } from "../../../kernel/core/core.ts"
import { PageInRust } from "../../../kernel/core/page-in-rust.ts"
import { type CoreSource, type ModuleOf, wordsOf } from "../../../kernel/core/source.ts"
import { System } from "../../../kernel/page/system.ts"
import { lifeLock } from "../../../store/disk/disk-watch.ts"
import type { Locks } from "../../../store/disk/web-locks.ts"
import { swapGlobalWorker, useGlobalWorkerRestore } from "../../helpers/test-worker.ts"
import { Head, type Kernel, SharedStore } from "../core.ts"
import { isInRust } from "../core/files.ts"
import { chooseForFile } from "../scene.ts"
import { PlayedLocks, PlayedWorker } from "./played.ts"
import { chosenCore } from "./systems.ts"

await chooseForFile(afterAll)

const Step = {
  MANIFEST: "manifest.json",
  TABLES: "the tables are made",
  INSTANCE: "the page has its instance",
  LOCK: "the lock is asked for",
  DISK: "the disk Worker starts",
} as const
const PROGRAMS = ["dash", "ls"]
const FILES = PROGRAMS.map((id) => `${id}.wasm`)
const LIST = {
  programs: PROGRAMS.map((id) => ({ id, path: `/usr/bin/${id}`, aliases: [] })),
}
/** So long nothing happens by itself. */
const QUIET_MS = 20
/** A module with nothing in it. */
const EMPTY = Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0)

const steps: string[] = []
/** What the page has said about trouble that didn't end the start. */
const troubles: unknown[] = []
const answers = new Map<string, PromiseWithResolvers<Response>>()
const workers: PlayedWorker[] = []
class StartedWorker extends PlayedWorker {
  constructor() {
    super()
    workers.push(this)
  }
}
let fetches: Mock<typeof fetch>
useGlobalWorkerRestore(afterEach)
beforeEach(() => {
  steps.length = troubles.length = 0
  workers.length = 0
  answers.clear()
  swapGlobalWorker(StartedWorker)
  const played = (address: unknown): Promise<Response> => {
    const file = String(address).split("/").at(-1)!
    const answer = Promise.withResolvers<Response>()
    steps.push(file)
    answers.set(file, answer)
    return answer.promise
  }
  fetches = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(played, { preconnect: () => {} }),
  )
})
afterEach(() => fetches.mockRestore())

const until = async (isTrue: () => boolean): Promise<void> => {
  while (!isTrue()) await Bun.sleep(1)
}
const answer = (file: string, response: Response): void => answers.get(file)!.resolve(response)

/** The tables of the start, as soon as there are some. */
let words: Int32Array = new Int32Array()
class NotedPage extends PageInRust {
  constructor(kernel: Kernel, modules: CoreModules, onError: (error: unknown) => void) {
    super(kernel, modules, onError, () => {
      const core = new RustCore(modules, kernel)
      steps.push(Step.INSTANCE)
      return core
    })
  }
}
const notedCore = (core: CoreSource, others: Partial<CoreSource> = {}): CoreSource => ({
  ...core,
  PageInRust: NotedPage,
  async loadModules(...how) {
    const modules = await core.loadModules(...how)
    const [, { base }] = how
    words = new Int32Array(wordsOf(modules), base * Int32Array.BYTES_PER_ELEMENT)
    steps.push(Step.TABLES)
    return modules
  },
  ...others,
})
/** The disk Worker lives until this is resolved. */
let life = Promise.withResolvers<void>()
function begin(others?: Partial<CoreSource>): Promise<System> {
  life = Promise.withResolvers()
  const played = new PlayedLocks()
  const locks: Locks = {
    request(name, options, use) {
      steps.push(Step.LOCK)
      return played.request(name, options, use)
    },
  }
  return System.boot({
    core: notedCore(chosenCore.core!, others),
    locks,
    volume: "one",
    onError: (error) => troubles.push(error),
    startDisk: async ({ memory, at, life: name }) => {
      steps.push(Step.DISK)
      void played.request(lifeLock(name), {}, () => life.promise)
      SharedStore.format(memory, at, false)
      return new PlayedWorker() as unknown as Worker
    },
  })
}
const failureOf = (start: Promise<unknown>): Promise<unknown> =>
  start.then(
    () => "started",
    (error: unknown) => error,
  )

test.if(isInRust())(
  "the programs are asked for first, and the page's instance is there before they have come",
  async () => {
    const start = failureOf(begin())
    await until(() => steps.length > 0)
    await Bun.sleep(QUIET_MS)
    expect(steps).toEqual([Step.MANIFEST])
    answer(Step.MANIFEST, Response.json(LIST))
    await until(() => steps.includes(Step.INSTANCE))
    await Bun.sleep(QUIET_MS)
    const early = [Step.MANIFEST, ...FILES, Step.TABLES, Step.INSTANCE]
    // Nobody has looked at the volume yet, or made a store in the tables.
    expect(steps).toEqual(early)
    expect(words[Head.PAGES]).toBe(0)
    expect(troubles).toEqual([])
    for (const file of FILES) answer(file, new Response(EMPTY))
    await until(() => workers.length > 0)
    expect(steps.slice(0, early.length + 2)).toEqual(early.concat(Step.LOCK, Step.DISK))
    life.resolve()
    expect(String(await start)).toContain("the disk Worker has ended")
  },
)
const refused = new Error("no core today")
const noModule: ModuleOf = () => Promise.reject(refused)
test.if(isInRust())(
  "a core that can't be loaded ends the start before the list is there",
  async () => {
    const { loadModules } = chosenCore.core!
    const start = begin({ loadModules: (_, ...others) => loadModules(noModule, ...others) })
    expect(await failureOf(start)).toBe(refused)
    expect(steps).toEqual([Step.MANIFEST])
  },
)
test.if(isInRust())(
  "a core with nothing in it ends the start while the programs come",
  async () => {
    const { loadModules } = chosenCore.core!
    const empty: ModuleOf = () => WebAssembly.compile(EMPTY)
    const start = failureOf(begin({ loadModules: (_, ...others) => loadModules(empty, ...others) }))
    await until(() => steps.length > 0)
    answer(Step.MANIFEST, Response.json(LIST))
    expect(await start).toBeInstanceOf(Error)
    expect(steps).toEqual([Step.MANIFEST, ...FILES])
  },
)
test.if(isInRust())("without a list the start ends, and makes nothing for it", async () => {
  const unheard: unknown[] = []
  const hear = (reason: unknown): void => void unheard.push(reason)
  process.on("unhandledRejection", hear)
  const start = failureOf(begin())
  await until(() => steps.length > 0)
  answer(Step.MANIFEST, new Response("", { status: 503 }))
  expect(await start).toMatchObject({ name: "RuntimeFileError", status: 503 })
  await Bun.sleep(QUIET_MS)
  process.off("unhandledRejection", hear)
  expect({ steps, unheard }).toEqual({ steps: [Step.MANIFEST], unheard: [] })
})

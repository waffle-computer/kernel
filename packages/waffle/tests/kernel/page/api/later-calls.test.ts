/** The code of the page's calls about files and programs comes later than what a first prompt needs. */
import { afterAll, afterEach, expect, mock, test } from "bun:test"
import { installPrograms } from "../../../../kernel/page/api/catalog.ts"
import type { Download, LaterCode } from "../../../../kernel/page/api/later.ts"
import * as code from "../../../../kernel/page/api/later/code.ts"
import type { Page } from "../../../../kernel/page/api/page.ts"
import {
  type ProgramLoadState,
  type ProgramPackage,
  ProgramRollbackError,
  type ProgramsOptions,
} from "../../../../kernel/page/types/programs.ts"
import { Errno } from "../../../../vfs/errno.ts"
import { exited, NONE } from "../../../../kernel/tables/layout.ts"
import { endProcess } from "../../processes.ts"
import { workerOn } from "../beside.ts"
import { failureOf, one, until } from "./catalog/world.ts"
import { atOnce, begin, endPages, failOnce, NOT_LOADED, settled } from "./later-page.ts"
import { NotedClocks } from "../played.ts"
import { chooseForFile } from "../../scene.ts"

await chooseForFile(afterAll)

const encoder = new TextEncoder()
const WORKER = 0

afterEach(endPages)

/** As a program that prints this would do it. The page has both ends of the pipe. */
async function print(page: Page, text: string): Promise<void> {
  const { process } = await page.started
  const [[from, to]] = (await process.pipes(1)) as [readonly [number, number]]
  await process.give(to, encoder.encode(text))
  await process.take(from, text.length)
}
test("it loads when a program has first said something, and only once", async () => {
  const { page, download, files } = begin(atOnce)
  await page.started
  await settled()
  expect(download).toHaveBeenCalledTimes(0)
  await print(page, "$ ")
  await until(() => download.mock.calls.length > 0)
  await files.writeFile("/tmp/a", "a")
  expect(await files.readText("/tmp/a")).toBe("a")
  await print(page, "$ ")
  await settled()
  expect(download).toHaveBeenCalledTimes(1)
})
test("a program that ends without a word is enough too", async () => {
  const { page, download } = begin(atOnce)
  const { process, kernel } = await page.started
  const plan = { path: "/bin/quiet", argv: ["quiet"], env: {}, cwd: "/" }
  const descriptors = [NONE, NONE, NONE] as const
  await process.start({ ...plan, descriptors }, new AbortController().signal)
  await settled()
  expect(download).toHaveBeenCalledTimes(0)
  const { kernel: worker, jobs } = workerOn(kernel.memory, kernel.at, WORKER, [])
  jobs.begin()
  const slot = jobs.nextJob()
  expect(slot).not.toBe(NONE)
  jobs.finishJob(slot)
  endProcess(worker, slot, exited(0))
  await until(() => download.mock.calls.length > 0)
})
test("nothing asks for it once the runtime ends", async () => {
  const { page, download, end } = begin(atOnce)
  const { process } = await page.started
  const over = end()
  process.hasSpoken()
  await over
  await settled()
  expect(download).toHaveBeenCalledTimes(0)
})
test("a call that comes first loads it, also when it failed ahead of the call", async () => {
  const { page, download, files } = begin(atOnce)
  failOnce(failOnce(download))
  await print(page, "$ ")
  await until(() => download.mock.calls.length > 1)
  await settled()
  expect(await failureOf(files.readFile("/tmp/a"))).toMatchObject(NOT_LOADED)
  await files.writeFile("/tmp/a", "a")
  expect(await files.readText("/tmp/a")).toBe("a")
  expect(download).toHaveBeenCalledTimes(5)
})
test("programs in the options have it loaded beside the system, and others don't", async () => {
  expect(begin(atOnce).download).toHaveBeenCalledTimes(0)
  const { page, download, catalog } = begin(atOnce, { onDemand: [one("tool")] })
  expect(download).toHaveBeenCalledTimes(1)
  await page.installed
  expect(catalog.programs.get("tool")?.path).toBe("/bin/tool")
  expect(catalog.programs.path).toEqual(["/bin"])
})
test("programs of the options are there after the next call when their code couldn't be loaded", async () => {
  const offlineOnce = failOnce(mock(atOnce))
  const { page, catalog } = begin(offlineOnce, { onDemand: [one("tool")] })
  expect(await failureOf(catalog.programs.ready)).toMatchObject(NOT_LOADED)
  // Commands of the system go on without them.
  await page.installed
  expect(catalog.programs.status()).toEqual([])
  await catalog.programs.onDemand(one("other"))
  expect(Array.from(catalog.programs, ({ name }) => name)).toEqual(["tool", "other"])
})
test("a path is taken as soon as somebody registers it, long before that code is there", async () => {
  const { promise, resolve } = Promise.withResolvers<LaterCode>()
  const { files, catalog } = begin(() => promise)
  const installing = installPrograms(catalog, [one("tool")])
  expect(String(await failureOf(installPrograms(catalog, [one("tool")])))).toContain(
    "already registered",
  )
  expect(
    await failureOf(installPrograms(catalog, [one("tool", { path: "bin/tool" })])),
  ).toBeInstanceOf(TypeError)
  expect(catalog.programs.path).toEqual(["/bin"])
  resolve(code)
  const { dispose } = await installing
  expect(await files.listFiles("/bin")).toEqual(["/bin/tool"])
  await dispose()
  await until(async () => (await files.listFiles("/bin")).length === 0)
  await until(() => catalog.programs.path.length === 0)
})
test("a program whose registration couldn't load it says so, and leaves its path free", async () => {
  const { download, files, catalog } = begin(atOnce)
  failOnce(download)
  const states: ProgramLoadState[] = []
  const onLoad = (state: ProgramLoadState): void => void states.push(state)
  const failed = await failureOf(
    installPrograms(catalog, [one("tool", { preload: true })], {
      onLoad: (_, state) => onLoad(state),
    }),
  )
  expect(failed).toMatchObject(NOT_LOADED)
  expect(states).toMatchObject([{ kind: "error", error: NOT_LOADED }])
  await installPrograms(catalog, [one("tool")])
  expect(await files.listFiles("/bin")).toEqual(["/bin/tool"])
})
test("what the page writes just before the end is written, also when the code for it comes later", async () => {
  const { promise, resolve } = Promise.withResolvers<LaterCode>()
  const { page, files, end, beside } = begin(() => promise)
  await page.started
  const writing = Array.from({ length: 8 }, (_, at) => files.writeFile(`/tmp/${at}`, "last"))
  const over = end()
  await settled()
  resolve(code)
  await Promise.all(writing)
  await over
  expect(writing.map((_, at) => beside.root.isThere(`/tmp/${at}`))).toEqual(writing.map(() => true))
})
test("the end doesn't wait for good for code that never comes, and calls that wait for it end", async () => {
  const { page, files, catalog, end } = begin(
    () => new Promise(() => {}),
    {},
    {
      filesystem: { shutdownTimeoutMs: 50 },
    },
  )
  const reading = failureOf(files.readFile("/tmp/a"))
  const installing = failureOf(catalog.programs.onDemand(one("tool")))
  await page.started
  await end()
  expect(await installing).toMatchObject({ message: "Runtime is disposed" })
  expect(await reading).toMatchObject({ errno: Errno.ECANCELED })
})
type Begun = ReturnType<typeof begin>
/** What asks for that code before the system is there. */
const ASKING: readonly (readonly [string, ProgramsOptions, (begun: Begun) => unknown])[] = [
  ["loaded with the start", { preload: [one("tool")] }, () => {}],
  ["there from the start on", { onDemand: [one("tool")] }, () => {}],
  [
    "registered",
    {},
    ({ catalog }) => failureOf(installPrograms(catalog, [one("tool", { preload: true })])),
  ],
]
test.each(ASKING)(
  "a runtime that ends in its start, with a program that is %s, leaves no clock of the import behind",
  async (_, programs, ask) => {
    const { promise, resolve } = Promise.withResolvers<LaterCode>()
    const clocks = new NotedClocks()
    const begun = begin(() => promise, programs, { isStuck: true })
    ask(begun)
    const { made } = clocks
    await begun.end()
    const { left } = clocks
    clocks.end()
    resolve(code)
    expect(begun.download).toHaveBeenCalledTimes(1)
    expect(made).toBe(1)
    expect(left).toBe(0)
  },
)
test("neither does one whose last call has waited for that code for as long as it may", async () => {
  const { promise, resolve } = Promise.withResolvers<LaterCode>()
  const clocks = new NotedClocks()
  const filesystem = { shutdownTimeoutMs: 50 }
  const { page, files, end } = begin(() => promise, {}, { filesystem })
  const writing = failureOf(files.writeFile("/tmp/a", "a"))
  await page.started
  await end()
  const { made, left } = clocks
  clocks.end()
  expect(await writing).toMatchObject({ errno: Errno.ECANCELED })
  resolve(code)
  expect(made).toBe(1)
  expect(left).toBe(0)
})
test("a server that never sends it ends the call, and says who has asked", async () => {
  const { files } = begin(() => new Promise(() => {}), {}, { limitMs: 40 })
  expect(await failureOf(files.readFile("/tmp/a"))).toMatchObject({
    name: "RuntimeFileError",
    url: new URL("../../../../kernel/page/api/later.ts", import.meta.url).href,
    reason: "unreachable",
  })
})
test("whoever stops waiting for a file hears that at once, also while the code for it is on its way", async () => {
  const filesystem = { shutdownTimeoutMs: 50 }
  const { files } = begin(() => new Promise(() => {}), {}, { filesystem })
  const stop = new AbortController()
  const reading = failureOf(files.readFile("/tmp/a", { signal: stop.signal }))
  const gone = new Error("closed the file")
  stop.abort(gone)
  expect(await reading).toBe(gone)
})
test("an installation has its paths and options from the call on, long before that code is there", async () => {
  const { promise, resolve } = Promise.withResolvers<LaterCode>()
  const { catalog } = begin(() => promise)
  const heard: string[] = []
  const options = { onLoad: () => void heard.push("mine") }
  const packages = [one("tool")]
  const installing = installPrograms(catalog, packages, options)
  options.onLoad = () => void heard.push("another")
  packages[0] = one("other")
  expect(String(await failureOf(installPrograms(catalog, [one("tool")])))).toContain(
    "already registered",
  )
  expect(catalog.programs.path).toEqual(["/bin"])
  resolve(code)
  const { executables, dispose } = await installing
  expect(executables).toEqual(["/bin/tool"])
  await failureOf(catalog.programs.preload("tool").catch(() => {}))
  await dispose()
  expect(heard).not.toContain("another")
  expect(catalog.programs.path).toEqual([])
})
test("an installation that is cancelled while that code is on its way ends at once, and leaves its paths free", async () => {
  const { catalog } = begin(() => new Promise(() => {}))
  const stop = new AbortController()
  const installing = failureOf(installPrograms(catalog, [one("tool")], { signal: stop.signal }))
  stop.abort()
  expect(await installing).toMatchObject({ message: "Program installation was cancelled" })
  expect(catalog.programs.path).toEqual([])
})
test("an installation whose code can't be loaded leaves its paths free, and the next one works", async () => {
  const { catalog } = begin(failOnce(mock(atOnce)))
  expect(await failureOf(installPrograms(catalog, [one("tool")]))).toMatchObject(NOT_LOADED)
  expect(catalog.programs.path).toEqual([])
  expect((await installPrograms(catalog, [one("tool")])).executables).toEqual(["/bin/tool"])
})
/** A package that says how often it was told to release what it has. */
function releasing(work = async (): Promise<void> => {}) {
  const dispose = mock(work)
  return { dispose, pkg: { ...one("tool"), dispose } satisfies ProgramPackage }
}
const never: Download = () => new Promise(() => {})
test.each([
  ["comes later", never],
  ["is there", atOnce],
])(
  "an installation that is cancelled right after its call releases its package, when the code %s",
  async (_, download) => {
    const { page, files, catalog } = begin(download)
    await page.started
    if (download === atOnce) await files.stat("/")
    const { pkg, dispose } = releasing()
    const stop = new AbortController()
    const installing = failureOf(installPrograms(catalog, [pkg], { signal: stop.signal }))
    stop.abort()
    expect(await installing).toMatchObject({ message: "Program installation was cancelled" })
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(catalog.programs.path).toEqual([])
  },
)
test("an installation whose code can't be loaded releases all its packages, and says what went wrong there", async () => {
  const { catalog } = begin(failOnce(mock(atOnce)))
  const broken = new Error("its files are still open")
  const first = releasing(() => Promise.reject(broken))
  const second = releasing()
  const packages = [first.pkg, { ...second.pkg, programs: one("other").programs }]
  const failure = await failureOf(installPrograms(catalog, packages))
  expect(failure).toBeInstanceOf(ProgramRollbackError)
  expect((failure as ProgramRollbackError).errors).toMatchObject([NOT_LOADED, broken])
  expect(second.dispose).toHaveBeenCalledTimes(1)
  expect(catalog.programs.path).toEqual([])
})
test("the end waits until a package is released whose installation still waited for its code", async () => {
  const { catalog, end } = begin(never)
  let isOver = false
  const { pkg } = releasing(async () => {
    await settled()
    isOver = true
  })
  const installing = failureOf(installPrograms(catalog, [pkg]))
  await end()
  expect(isOver).toBe(true)
  expect(String(await installing)).toContain("disposed")
})
test("a program can't be registered any more once the runtime ends", async () => {
  const { catalog, end } = begin(atOnce)
  const over = end()
  expect(String(await failureOf(installPrograms(catalog, [one("tool")])))).toContain("disposed")
  await over
})
test("the lists in the options count from the call on", async () => {
  const onDemand = [one("tool")]
  const { page, catalog } = begin(atOnce, { onDemand })
  onDemand.push(one("late"))
  await page.installed
  expect(Array.from(catalog.programs, ({ name }) => name)).toEqual(["tool"])
})
test("an installation of a program that says nothing of its bytes leaves its paths free", async () => {
  const { catalog } = begin(atOnce)
  const empty = { name: "empty", programs: [{ path: "/bin/tool" }] } as unknown as ProgramPackage
  expect(await failureOf(installPrograms(catalog, [one("first"), empty]))).toBeInstanceOf(TypeError)
  expect(catalog.programs.path).toEqual([])
})

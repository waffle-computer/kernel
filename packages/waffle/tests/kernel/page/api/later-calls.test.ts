/** The code of the page's calls about files and programs comes later than what a first prompt needs. */
import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { bootOf } from "../../../../kernel/page/api/boot.ts"
import { catalogOf } from "../../../../kernel/page/api/catalog.ts"
import { filesOf } from "../../../../kernel/page/api/files.ts"
import type { Download, LaterCode } from "../../../../kernel/page/api/later.ts"
import * as code from "../../../../kernel/page/api/later/code.ts"
import { readLife } from "../../../../kernel/page/api/life/options.ts"
import { live } from "../../../../kernel/page/api/life/run.ts"
import type { Page } from "../../../../kernel/page/api/page.ts"
import { programsOf } from "../../../../kernel/page/api/programs.ts"
import { openStreams } from "../../../../kernel/page/api/streams.ts"
import type { ProgramLoadState, ProgramsOptions } from "../../../../kernel/page/types/programs.ts"
import type { RuntimeOptions } from "../../../../runtime.ts"
import { Errno } from "../../../../vfs/errno.ts"
import { exited, newStat, NONE, ROOT_INO } from "../../core.ts"
import { failureOf, one, until, WASM } from "./catalog/world.ts"
import { machineOf } from "./life/machine.ts"

const encoder = new TextEncoder()
const offline = new Error("offline")
const source = async (): Promise<Uint8Array> => WASM

const ends: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const end of ends.splice(0)) await end().catch(() => {})
})
/** A page of its own, whose later code comes from `download`. */
function begin(
  given: Download,
  programs: ProgramsOptions = {},
  { limitMs, filesystem }: { limitMs?: number; filesystem?: RuntimeOptions["filesystem"] } = {},
) {
  const download = mock(given)
  const { page, api } = live({ programs }, readLife({ filesystem }), {
    start: async () => machineOf(),
    view: undefined,
    onError: () => {},
    leavePage: () => {},
    loadLater: download,
    startLimit: limitMs === undefined ? undefined : { limitMs },
  })
  ends.push(api.dispose)
  return { page, download, end: api.dispose, files: filesOf(page), catalog: catalogOf(page) }
}
const atOnce: Download = async () => code
/** As a program that prints this would do it. The page has both ends of the pipe. */
async function print(page: Page, text: string): Promise<void> {
  const { process } = await page.started
  const [[from, to]] = (await process.pipes(1)) as [readonly [number, number]]
  await process.give(to, encoder.encode(text))
  await process.take(from, text.length)
}
const settled = (): Promise<void> => Bun.sleep(5)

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
  const slot = kernel.nextJob()
  kernel.takeJob(slot)
  kernel.finishJob(slot)
  kernel.end(slot, exited(0))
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
  download.mockRejectedValueOnce(offline).mockRejectedValueOnce(offline)
  await print(page, "$ ")
  await until(() => download.mock.calls.length > 0)
  await settled()
  expect(await failureOf(files.readFile("/tmp/a"))).toBe(offline)
  await files.writeFile("/tmp/a", "a")
  expect(await files.readText("/tmp/a")).toBe("a")
  expect(download).toHaveBeenCalledTimes(3)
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
  const offlineOnce = mock(atOnce).mockRejectedValueOnce(offline)
  const { page, catalog } = begin(offlineOnce, { onDemand: [one("tool")] })
  expect(await failureOf(catalog.programs.ready)).toBe(offline)
  // Commands of the system go on without them.
  await page.installed
  expect(catalog.programs.status()).toEqual([])
  await catalog.programs.onDemand(one("other"))
  expect(Array.from(catalog.programs, ({ name }) => name)).toEqual(["tool", "other"])
})
test("a path is taken as soon as somebody registers it, long before that code is there", async () => {
  const { promise, resolve } = Promise.withResolvers<LaterCode>()
  const { page, files, catalog } = begin(() => promise)
  const release = catalog.registerProgram("/bin/tool", { source })
  expect(() => catalog.registerProgram("/bin/tool", { source })).toThrow("already registered")
  expect(() => catalog.registerProgram("bin/tool", { source })).toThrow(TypeError)
  expect(catalog.programs.path).toEqual(["/bin"])
  resolve(code)
  await page.installed
  expect(await files.listFiles("/bin")).toEqual(["/bin/tool"])
  release()
  await until(async () => (await files.listFiles("/bin")).length === 0)
  await until(() => catalog.programs.path.length === 0)
})
test("a program whose registration couldn't load it says so, and leaves its path free", async () => {
  const { page, download, files, catalog } = begin(atOnce)
  download.mockRejectedValueOnce(offline)
  const states: ProgramLoadState[] = []
  const onLoad = (state: ProgramLoadState): void => void states.push(state)
  const release = catalog.registerProgram("/bin/tool", { source, preload: true, onLoad })
  await page.installed
  expect(states).toEqual([{ kind: "error", error: offline }])
  release()
  catalog.registerProgram("/bin/tool", { source })
  await page.installed
  expect(await files.listFiles("/bin")).toEqual(["/bin/tool"])
})
const TOOL = "/tmp/tool"
const starts: Readonly<Record<string, (page: Page) => Promise<unknown>>> = {
  command: (page) => programsOf(page, openStreams, noNetwork).spawn(TOOL).result,
  system: (page) => bootOf(page).boot(TOOL),
}
const noNetwork = (): Promise<never> => Promise.reject(offline)
/** Whether the program is there when it is started, which then fails. */
async function whenStarted(page: Page): Promise<{ readonly errno: Promise<number> }> {
  const { process, files } = await page.started
  const { promise: errno, resolve } = Promise.withResolvers<number>()
  const look = async (): Promise<never> => {
    resolve(files.stat(ROOT_INO, TOOL, true, newStat()))
    throw offline
  }
  spyOn(process, "start").mockImplementation(look)
  spyOn(process, "startFirst").mockImplementation(look)
  return { errno }
}
for (const [name, start] of Object.entries(starts)) {
  test(`a ${name} finds the program that the page began to write just before`, async () => {
    const { promise, resolve } = Promise.withResolvers<LaterCode>()
    const { page, files } = begin(() => promise)
    const { errno } = await whenStarted(page)
    const writing = files.writeFile(TOOL, WASM)
    const starting = failureOf(start(page))
    await settled()
    resolve(code)
    expect(await errno).toBe(0)
    await Promise.all([writing, starting])
  })
  test(`a ${name} starts although the code for an earlier call can't be loaded`, async () => {
    const { page, files } = begin(() => Promise.reject(offline))
    const { errno } = await whenStarted(page)
    const writing = failureOf(files.writeFile(TOOL, WASM))
    const starting = failureOf(start(page))
    expect(await errno).toBeLessThan(0)
    expect(await writing).toBe(offline)
    await starting
  })
}
test("what the page writes just before the end is written, also when the code for it comes later", async () => {
  const { promise, resolve } = Promise.withResolvers<LaterCode>()
  const { page, files, end } = begin(() => promise)
  const { files: kernelFiles } = await page.started
  const writing = Array.from({ length: 8 }, (_, at) => files.writeFile(`/tmp/${at}`, "last"))
  const over = end()
  await settled()
  resolve(code)
  await Promise.all(writing)
  await over
  const stat = newStat()
  expect(writing.map((_, at) => kernelFiles.stat(ROOT_INO, `/tmp/${at}`, true, stat))).toEqual(
    writing.map(() => 0),
  )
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
test("a server that never sends it ends the call, and says who has asked", async () => {
  const { files } = begin(() => new Promise(() => {}), {}, { limitMs: 40 })
  expect(await failureOf(files.readFile("/tmp/a"))).toMatchObject({
    name: "RuntimeFileError",
    url: new URL("../../../../kernel/page/api/later.ts", import.meta.url).href,
    reason: "unreachable",
  })
})

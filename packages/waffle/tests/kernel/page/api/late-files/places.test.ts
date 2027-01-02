/** Where names may come later: what the page looks at, and when it needs its code for that. */
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test"
import { lazyPathsOf } from "../../../../../kernel/page/api/late-files.ts"
import type { Started } from "../../../../../kernel/page/api/page.ts"
import { Ending, type LastSteps } from "../../../../../kernel/page/own/ending.ts"
import { type Place, Places } from "../../../../../kernel/page/own/late/places.ts"
import { Supplies } from "../../../../../kernel/page/own/supplies.ts"
import type { PageFiles } from "../../../../../kernel/page/page-files.ts"
import { nextTurn } from "../../../../../kernel/tables/sleep.ts"
import { Errno as StoreErrno } from "../../../../../kernel/tables/files.ts"
import { aroundListing } from "../../after-look.ts"
import { endAll, start } from "../rooted/product.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

afterEach(async () => {
  mock.restore()
  await endAll()
})

/** Reported errors come a turn later. */
const REPORT_TURNS = 5
const LAST_STEPS: LastSteps = { kill: () => {}, save: () => {}, leave: () => {} }
const offline = new Error("offline")
const nothing = () => Promise.resolve()

function codeOf() {
  return mock(() => import("../../../../../kernel/page/own/late/names.ts"))
}
/** What `registerLazyPaths` has of a page, and what was reported. */
function pageOf(started: Promise<{ readonly files: PageFiles }>) {
  const reported = spyOn(globalThis, "reportError").mockImplementation(() => {})
  const page = {
    started,
    afterFileCalls: () => started as Promise<Started>,
    ending: new Ending(),
    supplies: new Supplies(),
    installed: Promise.resolve() as Promise<unknown>,
  }
  const errors = async (): Promise<unknown[]> => {
    for (let turn = 0; turn < REPORT_TURNS; turn++) await nextTurn()
    return reported.mock.calls.flat()
  }
  return { page, errors }
}

test("code that couldn't be loaded once stops no command, and the next registration asks for it again", async () => {
  const { files, filesystem } = await start()
  await filesystem.mkdirp("/work/one")
  const download = codeOf()
  download.mockRejectedValueOnce(offline)
  const { page, errors } = pageOf(Promise.resolve({ files }))
  const register = lazyPathsOf(page, download)
  const asked: string[] = []
  register({ prefixes: ["/work/one"] }, async (path) => void asked.push(path))
  await page.installed
  expect(await errors()).toEqual([offline])
  register({ prefixes: ["/work/two"] }, nothing)
  await page.installed
  expect(download).toHaveBeenCalledTimes(2)
  // The first registration has what it needs too, then.
  await page.supplies.name("/work/one/file", new AbortController().signal)
  expect(asked).toEqual(["/work/one/file"])
  expect((await errors()).length).toBe(1)
})

test("a command waits until lazy names were looked for, and that comes after the page's earlier file calls", async () => {
  const { files } = await start()
  const { promise, resolve } = Promise.withResolvers<Started>()
  const { page } = pageOf(Promise.resolve({ files }))
  page.afterFileCalls = () => promise
  lazyPathsOf(page)({ prefixes: ["/lib"] }, nothing)
  let isReady = false
  const installed = page.installed.then(() => void (isReady = true))
  await Bun.sleep(20)
  expect(isReady).toBe(false)
  resolve({ files } as Started)
  await installed
})

test("a runtime that didn't start, or ends meanwhile, reports nothing about lazy names", async () => {
  const failed = pageOf(Promise.reject(new Error("no system")))
  lazyPathsOf(failed.page)({ prefixes: ["/lib"] }, nothing)
  await failed.page.installed
  expect(await failed.errors()).toEqual([])

  const { files } = await start()
  const { page, errors } = pageOf(Promise.resolve({ files }))
  const code = Promise.withResolvers<never>()
  lazyPathsOf(page, () => code.promise)({ prefixes: ["/lib"] }, nothing)
  await page.ending.end(LAST_STEPS)
  code.reject(offline)
  await page.installed
  expect(await errors()).toEqual([])
})

test("looks at the same time all answer with what is there", async () => {
  const { files, filesystem } = await start()
  await filesystem.mkdirp("/work/deep")
  const places = new Places(files, () => ["/work", "/none/below"])
  const all = await Promise.all([places.look(), places.look()])
  const wanted = new Map<string, Place>([
    ["/work", { directory: "/work" }],
    ["/none/below", { directory: "/", missing: "none" }],
  ])
  expect(all).toEqual([wanted, wanted])
})

test("a directory added during a long listing is marked on the next look", async () => {
  const { files, filesystem, beside } = await start()
  await filesystem.writeFile("/lib/file", "x")
  // The last directory already present comes in the second part.
  for (let i = 0; i < 300; i++) expect(beside.system.link("/lib/file", `/lib/name-${i}`)).toBe(0)
  expect(beside.system.mkdir("/lib/last")).toBe(0)
  let parts = 0
  aroundListing(files, (read) => {
    const next = read()
    if (++parts === 1) expect(beside.system.mkdir("/lib/later")).toBe(0)
    return next
  })
  const places = new Places(files, () => ["/lib"])
  await places.look()
  expect(files.inRust.look("/lib/last/file")).toMatchObject({ canComeLater: true })
  expect(files.inRust.look("/lib/later/file")).toMatchObject({ canComeLater: false })
  await places.look()
  expect(files.inRust.look("/lib/later/file")).toMatchObject({ canComeLater: true })
})

test("a prefix has its place where a link leads, and none when that is a file", async () => {
  const { files, filesystem, beside } = await start()
  await filesystem.writeFile("/work/file", "x")
  beside.root.symlink("/work/file", "/to-file")
  beside.root.symlink("/work", "/to-work")
  const places = new Places(files, () => ["/work/file", "/to-file", "/to-work"])
  expect(await places.look()).toEqual(new Map([["/to-work", { directory: "/work" }]]))
})

for (const errno of [StoreErrno.NOENT, StoreErrno.NOTDIR, StoreErrno.LOOP])
  test(`a lost directory scan is not cached after errno ${errno}`, async () => {
    const { files, filesystem } = await start()
    await filesystem.mkdirp("/lib/deep")
    const places = new Places(files, () => ["/lib"])
    const rust = files.inRust!
    spyOn(rust, "open").mockReturnValueOnce(-errno)
    await places.look()
    expect(rust.look("/lib/deep/file")).toMatchObject({ canComeLater: false })
    places.changed()
    await places.look()
    expect(rust.look("/lib/deep/file")).toMatchObject({ canComeLater: true })
  })

/** `turn` comes right before the page opens a directory the next time, and once more right after that. */
function aroundOpen(files: PageFiles, turn: () => void): void {
  const turned = (open: () => number): number => {
    turn()
    const handle = open()
    turn()
    return handle
  }
  const inRust = files.inRust!
  const open = inRust.open.bind(inRust)
  spyOn(inRust, "open").mockImplementationOnce((...given) => turned(() => open(...given)!))
}
test("the names of another directory that was there for a moment are not taken for its own", async () => {
  const { beside, files, filesystem } = await start()
  await filesystem.mkdirp("/first/lib/deep")
  await filesystem.mkdirp("/second/lib")
  let turns = 0
  aroundOpen(files, () => {
    turns++
    for (const [from, to] of [
      ["/first", "/third"],
      ["/second", "/first"],
      ["/third", "/second"],
    ] as const)
      expect(beside.root.rename(from, to)).toBe(0)
  })
  const marks = spyOn(files.inRust!, "awaitNames")
  const marked = (): string[] => marks.mock.calls.map(([path]) => path)
  const places = new Places(files, () => ["/first/lib"])
  await places.look()
  expect([turns, marked()]).toEqual([2, ["/first/lib"]])
  places.changed()
  await places.look()
  expect(marked()).toContain("/first/lib/deep")
})

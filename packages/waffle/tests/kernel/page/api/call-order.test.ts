/** What the page starts or looks at finds what the page's own file calls did before, also when nobody has waited for those. */
import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { bootOf } from "../../../../kernel/page/api/boot.ts"
import { installPrograms } from "../../../../kernel/page/api/catalog.ts"
import { lateFilesOf } from "../../../../kernel/page/api/late-files.ts"
import type { LaterCode } from "../../../../kernel/page/api/later.ts"
import * as code from "../../../../kernel/page/api/later/code.ts"
import { foldersOf, mountsOf } from "../../../../kernel/page/api/mounts.ts"
import { lookupIn } from "../../../../kernel/page/api/network/lookup.ts"
import type { Page } from "../../../../kernel/page/api/page.ts"
import { programsOf } from "../../../../kernel/page/api/programs.ts"
import { rootedOf } from "../../../../kernel/page/api/rooted.ts"
import { openStreams } from "../../../../kernel/page/api/streams.ts"
import { terminalsOf } from "../../../../kernel/page/api/terminals.ts"
import type { CommandOptions } from "../../../../kernel/page/types/commands.ts"
import { ProgramConflictError } from "../../../../kernel/page/types/programs.ts"
import { newStat, ROOT_INO } from "../../core.ts"
import { endWorlds, failureOf, one, WASM, World } from "./catalog/world.ts"
import { atOnce, begin, endPages, offline, settled } from "./later-page.ts"

afterEach(async () => {
  await endPages()
  await endWorlds()
})

const encoder = new TextEncoder()
const TOOL = "/tmp/tool"
/** Long enough that it isn't done when the next call begins. */
const FOLDER = "/tmp/one/two/three/four"
const NAMED = "/bin/named"
const HOST = "near.test"
const LARGE = 1024 * 1024

type Made = ReturnType<typeof begin>
const noNetwork = (): Promise<never> => Promise.reject(offline)
const spawn = (page: Page, options?: Omit<CommandOptions, "filesystem">): Promise<unknown> =>
  programsOf(page, openStreams, noNetwork).spawn(TOOL, [], options).result

/** Runs `start`. Answers whether its program was there when the kernel was asked for it. No program runs. */
async function finds({ page }: Made, start: () => Promise<unknown>): Promise<boolean> {
  const { process, files } = await page.started
  const { promise: errno, resolve } = Promise.withResolvers<number>()
  const look = async (): Promise<never> => {
    resolve(files.stat(ROOT_INO, TOOL, true, newStat()))
    throw offline
  }
  spyOn(process, "start").mockImplementation(look)
  spyOn(process, "startFirst").mockImplementation(look)
  const over = failureOf(start())
  const isThere = (await errno) === 0
  await over
  return isThere
}
const works = async (work: Promise<unknown>): Promise<boolean> =>
  (await failureOf(work)) === undefined

/** Everything that starts a program or looks at files. Each answers whether it has found what was written before it. */
const kinds: Readonly<Record<string, (world: Made) => Promise<boolean>>> = {
  "a command": (world) => finds(world, () => spawn(world.page)),
  "a command on a terminal": (world) =>
    finds(world, () => {
      const terminal = terminalsOf(world.page).openTerminal({ cols: 80, rows: 24 })
      return spawn(world.page, { terminal })
    }),
  "a command whose output looks like a terminal's": (world) =>
    finds(world, () => spawn(world.page, { terminal: true })),
  "a system": (world) => finds(world, () => bootOf(world.page).boot(TOOL)),
  "filesystem.root()": ({ page }) => works(rootedOf(page).root(FOLDER)),
  "a directory's handle": ({ page }) => works(foldersOf(page).directoryHandle(FOLDER)),
  "a mount": ({ page }) =>
    works(mountsOf(page).mounts.mount({ type: "tmpfs", at: encoder.encode(FOLDER) })),
  "a watch": async ({ page }) => {
    const { promise, resolve } = Promise.withResolvers<boolean>()
    const { openWatches } = await page.started
    const watches = openWatches()
    const watch = watches.watch.bind(watches)
    spyOn(watches, "watch").mockImplementation(async (...given) => {
      const leave = watch(...given)
      resolve(works(leave))
      return leave
    })
    lateFilesOf(page).watch(FOLDER)
    return promise
  },
  "an installation": async ({ catalog }) =>
    (await failureOf(installPrograms(catalog, [one("named")]))) instanceof ProgramConflictError,
  "a lookup": async ({ page }) => {
    const [found] = await lookupIn(page.later, page.ending)(HOST)
    return found?.address === "10.1.2.3"
  },
}
/** Nobody waits for these. Whole contents come one after the other, so the last ones have not begun for a while. */
const write = ({ files }: Made): readonly Promise<unknown>[] => [
  files.writeFile("/tmp/large", new Uint8Array(LARGE)),
  files.mkdirp(FOLDER),
  files.writeFile("/etc/hosts", `10.1.2.3 ${HOST}\n`),
  files.writeFile(NAMED, "of the page"),
  files.writeFile(TOOL, WASM),
]
for (const [name, find] of Object.entries(kinds)) {
  test(`${name} finds what the page has just written, while the code for that comes over a slow line`, async () => {
    const { promise, resolve } = Promise.withResolvers<LaterCode>()
    const world = begin(() => promise)
    const writing = write(world)
    const found = find(world)
    await settled()
    resolve(code)
    expect(await found).toBe(true)
    await Promise.all(writing)
  })
  test(`${name} finds what the page has just written, when the code for that is there`, async () => {
    const world = begin(atOnce)
    await world.page.started
    await world.files.stat("/")
    const writing = write(world)
    expect(await find(world)).toBe(true)
    await Promise.all(writing)
  })
  test(`${name} goes on when the code for an earlier call can't be loaded`, async () => {
    const world = begin(mock(atOnce).mockRejectedValueOnce(offline))
    const writing = world.files.writeFile(TOOL, WASM)
    const found = find(world)
    expect(await failureOf(writing)).toMatchObject({ cause: offline })
    expect(await found.catch(() => false)).toBe(false)
  })
}
const folders: Readonly<Record<string, (page: Page) => (path: string) => Promise<unknown>>> = {
  "filesystem.root()": (page) => rootedOf(page).root,
  "a directory's handle": (page) => foldersOf(page).directoryHandle,
}
test.each(Object.entries(folders))(
  "%s finds what the page has just written, also when it was used before",
  async (_, openIn) => {
    const world = begin(atOnce)
    const open = openIn(world.page)
    await open("/")
    const writing = write(world)
    expect(await failureOf(open(FOLDER))).toBeUndefined()
    await Promise.all(writing)
  },
)
const starts = Object.entries(kinds).slice(0, 4)
test.each(starts)(
  "%s waits for no code when the page has made no file call before",
  async (_, start) => {
    const world = begin(() => new Promise(() => {}))
    expect(await start(world)).toBe(false)
  },
)
test("a command doesn't wait for what the app itself still has to do for a file", async () => {
  const { runtime } = new World()
  // Its bytes are there only when a command has run, as with a package that unpacks something first.
  let ran = 0
  const source = async (): Promise<Uint8Array> => {
    await runtime.run("/bin/none")
    ran++
    return WASM
  }
  await installPrograms(runtime, [one("tool", { source })])
  await runtime.filesystem.readFile("/bin/tool")
  expect(ran).toBe(1)
})

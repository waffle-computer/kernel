/** `runtime.filesystem.watch` as main has it: numbered events, everything below, and all of it heard before `sync` is over. */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import type {
  FilesystemWatchHandle,
  FilesystemWatchOptions,
} from "../../../../../kernel/page/types/files.ts"
import { nextTurn } from "../../../../../kernel/tables/sleep.ts"
import { LockKeeper } from "../../../lock-keeper.ts"
import { WatchesInRust } from "../../../../../kernel/core/watches-in-rust.ts"
import { Disk, type FileRuntime } from "../files/file-runtime.ts"
import { bytesOf, endAll, start } from "../rooted/product.ts"
import { fill, optionsFor } from "./reader.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

afterEach(endAll)

const BURST = 500
/** Enough for all that a page does without the lock. */
const TURNS = 50
/** The page and `others` have the numbers before it. */
const PROGRAM_OWNER = 5
/** The page looks at least four times a second. */
const MOMENT_MS = 600

type Batch = Parameters<NonNullable<FilesystemWatchOptions["onBatch"]>>[0]
interface Heard {
  readonly batches: Batch[]
  readonly handle: FilesystemWatchHandle
  readonly closes: () => number
  readonly names: () => string[]
}
type Watching = Awaited<ReturnType<typeof start>>["filesystem"]
/** The kernel knows of the watch when this is over, and what was needed for that is forgotten. */
async function listen(
  filesystem: Watching,
  path: string,
  options: FilesystemWatchOptions = {},
): Promise<Heard> {
  const batches: Batch[] = []
  let closes = 0
  const handle = filesystem.watch(path, {
    ...options,
    onBatch: (batch) => void batches.push(batch),
    onClose: () => void closes++,
  })
  while (batches.length === 0) {
    if (closes > 0) throw new Error(`nobody can watch ${path}`)
    await filesystem.writeFile(`${path}/probe`, "")
    await filesystem.sync()
  }
  batches.length = 0
  const names = (): string[] =>
    batches.flatMap(({ kind, events }) =>
      events.length > 0 ? events.map(({ type, name }) => `${type} ${name}`) : [kind],
    )
  return { batches, handle, names, closes: () => closes }
}

for (const disk of [Disk.NONE, Disk.CALM])
  test(`everything before a sync is heard when it is over, with files ${disk}`, async () => {
    const { filesystem } = await start({ disk })
    await filesystem.mkdirp("/work/deep")
    const heard = await listen(filesystem, "/work")
    const root = await filesystem.root("/work")
    for (const sync of [filesystem.sync, root.sync]) {
      await filesystem.writeFile("/work/deep/file", "text")
      await sync()
      expect(heard.names()).toContain("change deep/file")
      heard.batches.length = 0
    }
    expect(heard.closes()).toBe(0)
  })

test("a watch hears of all below, unless it says no", async () => {
  const { filesystem } = await start()
  await filesystem.mkdirp("/work/deep")
  const all = await listen(filesystem, "/work")
  const flat = await listen(filesystem, "/work", { recursive: false })
  await filesystem.sync()
  all.batches.length = 0
  await filesystem.writeFile("/work/deep/file", "text")
  await filesystem.writeFile("/work/near", "text")
  await filesystem.sync()
  expect(all.names()).toEqual(expect.arrayContaining(["rename deep/file", "rename near"]))
  expect(flat.names()).toContain("rename near")
  expect(flat.names().filter((name) => name.includes("deep/"))).toEqual([])
})

test("events of one watch are numbered in their order", async () => {
  const { filesystem } = await start()
  await filesystem.mkdirp("/work")
  const ids: bigint[] = []
  const more: unknown[] = []
  filesystem.watch("/work", {
    onEvent: (batch) => void more.push(batch),
    onBatch: ({ events }) => void ids.push(...events.map(({ id }) => id)),
  })
  for (let turn = 0; ids.length < 20; turn++) {
    await filesystem.writeFile(`/work/${turn}`, "text")
    await filesystem.sync()
  }
  expect(ids).toEqual(ids.map((_, at) => BigInt(at + 1)))
  expect(more.length).toBeGreaterThan(0)
})

/** Every watch that the end of the runtime would still close. */
function keptForTheEnd() {
  const kept = new Set<unknown>()
  const { addEventListener, removeEventListener } = AbortSignal.prototype
  const adds = spyOn(AbortSignal.prototype, "addEventListener")
  adds.mockImplementation(function (
    this: AbortSignal,
    ...given: Parameters<typeof addEventListener>
  ) {
    kept.add(given[1])
    addEventListener.apply(this, given)
  })
  const removes = spyOn(AbortSignal.prototype, "removeEventListener")
  removes.mockImplementation(function (
    this: AbortSignal,
    ...given: Parameters<typeof removeEventListener>
  ) {
    kept.delete(given[1])
    removeEventListener.apply(this, given)
  })
  const restore = (): void => {
    adds.mockRestore()
    removes.mockRestore()
  }
  return { has: ({ close }: FilesystemWatchHandle): boolean => kept.has(close), restore }
}
test("a watch that is closed is not kept until the runtime ends, whoever has closed it", async () => {
  const { filesystem } = await start()
  await filesystem.mkdirp("/work/short")
  const kept = keptForTheEnd()
  try {
    const early = filesystem.watch("/work")
    expect(kept.has(early)).toBe(true)
    early.close()
    const failed = filesystem.watch("/none")
    await failed.closed
    const { handle: open } = await listen(filesystem, "/work")
    const { handle: gone } = await listen(filesystem, "/work/short")
    expect([open, gone].map(kept.has)).toEqual([true, true])
    await filesystem.remove("/work/short/probe")
    await filesystem.remove("/work/short")
    await filesystem.sync()
    await gone.closed
    expect([early, failed, open, gone].map(kept.has)).toEqual([false, false, true, false])
    open.close()
    open.close()
    expect(kept.has(open)).toBe(false)
  } finally {
    kept.restore()
  }
})

test("a watch says that it is closed when its directory is gone", async () => {
  const { filesystem } = await start()
  await filesystem.mkdirp("/work/short")
  const heard = await listen(filesystem, "/work/short")
  await filesystem.remove("/work/short/probe")
  await filesystem.remove("/work/short")
  await filesystem.sync()
  await heard.handle.closed
  expect(heard.batches.at(-1)).toEqual({ kind: "closed", events: [] })
  expect(heard.batches.filter(({ kind }) => kind === "closed").length).toBe(1)
  expect(heard.closes()).toBe(1)
})

test("whoever closes a watch hears nothing more, and a runtime that ends closes the rest", async () => {
  const { filesystem, runtime } = await start()
  await filesystem.mkdirp("/work")
  const first = await listen(filesystem, "/work")
  const second = await listen(filesystem, "/work")
  await filesystem.sync()
  first.batches.length = 0
  first.handle.close()
  await first.handle.closed
  await filesystem.writeFile("/work/after", "text")
  await filesystem.sync()
  expect(first.names()).toEqual([])
  expect(second.names()).toContain("rename after")
  await runtime.dispose()
  await second.handle.closed
  first.handle.close()
  second.handle.close()
  expect([first.closes(), second.closes()]).toEqual([1, 1])
})

test("a path that isn't there is an error, and the watch is closed", async () => {
  const { filesystem } = await start()
  const errors: unknown[] = []
  let closes = 0
  const onClose = (): void => void closes++
  const { closed } = filesystem.watch("/none", { onError: (error) => errors.push(error), onClose })
  await closed
  expect(errors).toEqual([expect.any(Error)])
  expect(closes).toBe(1)
  // Without anybody to hear of the error it closes all the same.
  await filesystem.watch("/none").closed
})

test("filling a pending file is no change of it", async () => {
  const { filesystem } = await start()
  await filesystem.mkdirp("/work")
  const root = await filesystem.root("/work")
  await root.createPending("tool", await optionsFor("text"))
  const heard = await listen(filesystem, "/work", { recursive: false })
  await fill(root, await root.stat("tool"), "text")
  await filesystem.sync()
  expect(heard.names().filter((name) => name.includes("tool"))).toEqual([])
  await root.replaceFile("tool", bytesOf("new"), { durability: "visible", operation: "new" })
  await filesystem.sync()
  expect(heard.names()).toContain("rename tool")
})

test("a sync waits for the lock, so that it leaves nothing unheard", async () => {
  const { filesystem, memory, at } = await start()
  await filesystem.mkdirp("/work")
  const heard = await listen(filesystem, "/work")
  await filesystem.writeFile("/work/file", "text")
  const lock = new LockKeeper({ memory, at }, PROGRAM_OWNER)
  lock.take()
  let isOver = false
  const syncing = filesystem.sync().then(() => (isOver = true))
  for (let turn = 0; turn < TURNS; turn++) await nextTurn()
  expect([isOver, heard.names()]).toEqual([false, []])
  lock.drop()
  await syncing
  expect(heard.names()).toContain("rename file")
})

test("many changes at once come in few batches, whole and in their order", async () => {
  const { filesystem, beside } = await start()
  await filesystem.mkdirp("/work")
  const heard = await listen(filesystem, "/work")
  await filesystem.sync()
  heard.batches.length = 0
  const { user } = beside
  const wanted = Array.from({ length: BURST }, (_, turn) => `rename ${turn}`)
  for (let turn = 0; turn < BURST; turn++) expect(user.mkdir(`/work/${turn}`)).toBe(0)
  await filesystem.sync()
  expect(heard.names()).toEqual(wanted)
  expect(heard.batches.length).toBeLessThan(BURST / 20)
})

/** How often the page looks for changes in a moment in which nothing happens. */
async function looksAtRest({ watches }: FileRuntime): Promise<number> {
  // With the core in Rust the page asks that one.
  const looks = [spyOn(watches, "takeFor"), spyOn(WatchesInRust.prototype, "take")] as const
  await Bun.sleep(MOMENT_MS)
  const count = looks[0].mock.calls.length + looks[1].mock.calls.length
  for (const look of looks) look.mockRestore()
  return count
}
test("a page looks for changes only as long as somebody watches", async () => {
  const runtime = await start()
  const { filesystem } = runtime
  await filesystem.mkdirp("/work/short")
  // Two directories, because the kernel has one watch for each.
  const first = await listen(filesystem, "/work/short")
  const last = await listen(filesystem, "/work")
  first.handle.close()
  await first.handle.closed
  expect(await looksAtRest(runtime)).toBeGreaterThan(0)
  last.handle.close()
  await last.handle.closed
  expect(await looksAtRest(runtime)).toBe(0)

  const short = await listen(filesystem, "/work/short")
  await filesystem.remove("/work/short/probe")
  // Nobody asks for this with a sync, so the page has to look by itself again.
  await filesystem.remove("/work/short")
  await short.handle.closed
  expect(short.names()).toContain("rename probe")
  expect(await looksAtRest(runtime)).toBe(0)
})

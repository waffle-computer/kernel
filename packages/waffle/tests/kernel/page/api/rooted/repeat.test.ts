/** A request that is made again is done once and answered the same way. One that differs is refused. */
import { afterAll, afterEach, expect, test } from "bun:test"
import {
  Durability,
  type EntryVersion,
  type Publication,
  type RootedFilesystem,
} from "../../../../../kernel/page/types/rooted.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { MemoryFile } from "../../../../store/memory-file.ts"
import { Errno as StoreErrno } from "../../../../../kernel/tables/files.ts"
import { around } from "../files/around.ts"
import { Disk, errnoOf, type FileRuntime } from "../files/file-runtime.ts"
import {
  afterCrash,
  bytesOf,
  durable,
  endAll,
  names,
  read,
  stageOf,
  start,
  visible,
  waiting,
  write,
} from "./product.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

afterEach(endAll)

const BODY = "the same bytes"
/** More than is hashed and written in one go. */
const LARGE = "0123456789abcdef".repeat(20_000)
const operation = "once"

type Ask = (root: RootedFilesystem, durability: Durability) => Promise<Publication>
const ASKS: Readonly<Record<string, Ask>> = {
  bytes: (root, durability) => root.replaceFile("a", bytesOf(BODY), { operation, durability }),
  "many bytes": (root, durability) =>
    root.replaceFile("a", bytesOf(LARGE), { operation, durability }),
  "a stage": async (root, durability) =>
    root.replaceFile("a", await stageOf(root, BODY), { operation, durability }),
  "a link": (root, durability) => root.replaceSymlink("a", "b", { operation, durability }),
}
async function begin(file?: MemoryFile): Promise<{ all: FileRuntime; root: RootedFilesystem }> {
  const all = await start({ disk: Disk.CALM, ...(file && { file }) })
  const root = await all.filesystem.root("/")
  await root.replaceFile("b", bytesOf(BODY), visible("earlier"))
  await root.sync()
  return { all, root }
}

for (const [what, ask] of Object.entries(ASKS))
  for (const again of Object.values(Durability))
    for (const isSaved of [true, false])
      test(`${what}, again and ${again}, when it was ${isSaved ? "saved" : "not saved"}`, async () => {
        const file = new MemoryFile()
        const { all, root } = await begin(file)
        const first = await ask(root, Durability.VISIBLE)
        if (isSaved) await root.sync()
        const second = await ask(root, again)
        expect(second).toMatchObject({ ...first, durability: again })
        expect(waiting(all)).toEqual([])
        if (again === Durability.VISIBLE && !isSaved) return
        // The next page knows too, whatever happens to this one.
        const next = await afterCrash(file)
        const outcome = await (await next.filesystem.root("/")).reconcile(operation)
        expect(outcome).toMatchObject({ status: "committed", receipt: { version: first.version } })
      })

test("an operation is for one request only", async () => {
  const { all, root } = await begin()
  const same = visible(operation)
  const first = await root.replaceFile("a", bytesOf(BODY), same)
  const ifVersion = first.version
  const others: readonly (() => Promise<unknown>)[] = [
    () => root.replaceFile("a", bytesOf("other bytes"), same),
    () => root.replaceFile("other", bytesOf(BODY), same),
    () => root.replaceFile("a", bytesOf(BODY), { ...same, mode: 0o600 }),
    () => root.replaceFile("a", bytesOf(BODY), { ...same, ifSize: 14n }),
    () => root.replaceFile("a", bytesOf(BODY), { ...same, ifVersion }),
    () => root.replaceFile("a", bytesOf(BODY), { ...same, exclusive: true }),
    () => root.replaceFile("a", bytesOf(BODY), { ...same, ifSingleLink: true }),
    () => root.replaceFile("a", bytesOf(BODY), { ...same, followFinalSymlink: true }),
    () => root.replaceFile("a", bytesOf(BODY), { ...durable(operation), mode: 0o600 }),
    () => root.replaceSymlink("a", "b", same),
  ]
  for (const other of others) expect(await errnoOf(other())).toBe(Errno.EINVAL)
  const stage = await stageOf(root, "other bytes")
  expect(await errnoOf(root.replaceFile("a", stage, same))).toBe(Errno.EINVAL)
  // It can still be used for something else.
  await root.replaceFile("other", stage, visible("another"))
  expect(await read(root, "other")).toBe("other bytes")
  expect(await read(root, "a")).toBe(BODY)
  // A folder with the same names is another place.
  await root.mkdir("sub")
  const sub = await all.filesystem.root("/sub")
  expect(await errnoOf(sub.replaceFile("a", bytesOf(BODY), same))).toBe(Errno.EINVAL)
  expect(await names(sub, ".")).toEqual([])
  expect((await root.replaceFile("a", bytesOf(BODY), same)).version).toEqual(first.version)
  expect(waiting(all)).toEqual([])
})
test("bytes and a stage with the same contents are the same request", async () => {
  const { all, root } = await begin()
  for (const text of ["", BODY, LARGE]) {
    const options = visible(`with ${text.length}`)
    const first = await root.replaceFile("a", bytesOf(text), options)
    const stage = await root.stageFile()
    for (const part of [text.slice(0, 5), text.slice(5, 300_000), text.slice(300_000)])
      await stage.write(bytesOf(part))
    await stage.finish()
    expect(await root.replaceFile("a", stage, options)).toEqual(first)
    // It is used up by that.
    expect(await errnoOf(root.replaceFile("c", stage, visible("c")))).toBe(Errno.EINVAL)
  }
  expect(waiting(all)).toEqual([])
})
test("a condition need not hold any more when the request comes again", async () => {
  const { root } = await begin()
  const { version } = await root.stat("b")
  const requests = [
    ["b", { ifVersion: version }],
    ["b", { ifSize: 4n }],
    ["new", { exclusive: true }],
  ] as const
  for (const [i, [path, condition]] of requests.entries()) {
    const ask = () =>
      root.replaceFile(path, bytesOf("next"), { ...condition, ...visible(`condition ${i}`) })
    const first = await ask()
    await root.replaceFile(path, bytesOf("last"), visible(`last ${i}`))
    expect(await ask()).toEqual(first)
    expect(await read(root, path)).toBe("last")
  }
})
test("requests at once with one operation are one, also while the first waits for the disk", async () => {
  const { all, root } = await begin()
  for (const [i, how] of [visible, durable].entries()) {
    const ask = (text: string) => root.replaceFile("a", bytesOf(text), how(`at once ${i}`))
    const [one, two, other] = await Promise.all([ask(BODY), ask(BODY), errnoOf(ask("other"))])
    expect(two.version).toEqual(one.version)
    expect(other).toBe(Errno.EINVAL)
    expect(waiting(all)).toEqual([])
  }
})

test("on a full disk nothing changes, and there is nothing that a repeat could answer with", async () => {
  const file = new MemoryFile()
  const { all, root } = await begin(file)
  file.isDiskFull = true
  const ask = (text: string) => root.replaceFile("a", bytesOf(text), durable(operation))
  expect(await errnoOf(ask(BODY))).toBe(Errno.ENOSPC)
  file.isDiskFull = false
  expect(await errnoOf(root.stat("a"))).toBe(Errno.ENOENT)
  expect(waiting(all)).toEqual([])
  // Another request, as nothing is known of the first one.
  await ask("other bytes")
  expect(await read(root, "a")).toBe("other bytes")
})
for (const staged of [false, true])
  test(`a record that cannot be taken back stays uncommitted with ${staged ? "a stage" : "bytes"}`, async () => {
    const file = new MemoryFile()
    const { all, root } = await begin(file)
    const { files } = all
    const stage = staged ? await stageOf(root, BODY) : undefined
    let moveInRust: boolean | undefined
    const allowMove = around(files, "rename", (_, { isInRust }) => {
      moveInRust = isInRust
      return -StoreErrno.ACCES
    })
    let refusedInRust: boolean | undefined
    const restore = around(files, "unlink", (call, { given, isInRust }) => {
      const name = given[isInRust ? 0 : 1]
      if (typeof name !== "string" || !name.startsWith("r")) return call()
      refusedInRust = isInRust
      return -StoreErrno.IO
    })
    try {
      const options = durable(operation)
      const refused = stage
        ? root.replaceFile("a", stage, options)
        : root.replaceFile("a", bytesOf(BODY), options)
      expect(await errnoOf(refused)).toBe(Errno.EACCES)
      expect(moveInRust).toBe(Boolean(files.inRust))
      expect(refusedInRust).toBe(Boolean(files.inRust))
    } finally {
      restore()
      allowMove()
    }
    await stage?.abort()
    await root.sync()
    const beforeCleanup = file.crashed(() => false)
    await root.replaceSymlink("other", "a", visible("next"))
    expect(waiting(all)).toEqual([])
    const next = await afterCrash(beforeCleanup)
    const again = await next.filesystem.root("/")
    expect(await again.reconcile(operation)).toEqual({ status: "not-committed" })
    expect(await errnoOf(again.stat("a"))).toBe(Errno.ENOENT)
    expect(waiting(next)).toEqual([])
  })
test("a durable repeat that finds no room can be tried again with its stage", async () => {
  const file = new MemoryFile()
  const { all, root } = await begin(file)
  const first = await root.replaceFile("a", await stageOf(root, BODY), visible(operation))
  file.isDiskFull = true
  const stage = await stageOf(root, BODY)
  const again = () => root.replaceFile("a", stage, durable(operation))
  expect(await errnoOf(again())).toBe(Errno.ENOSPC)
  file.isDiskFull = false
  expect((await again()).version).toEqual(first.version)
  expect(waiting(all)).toEqual([])
  const next = await afterCrash(file)
  expect(await read(await next.filesystem.root("/"), "a")).toBe(BODY)
})
test("a stage gets its first answer again, although a program has written to its file since", async () => {
  const file = new MemoryFile()
  const { all, root } = await begin(file)
  const { files } = all
  const stage = await stageOf(root, BODY)
  const again = () => root.replaceFile("a", stage, durable(operation))
  const askSync = files.askSync.bind(files)
  let saves = 0
  // The first save is before the file gets its name, and the second one after that.
  files.askSync = () => {
    file.isDiskFull = ++saves > 1
    return askSync()
  }
  expect(await errnoOf(again())).toBe(Errno.ENOSPC)
  files.askSync = askSync
  file.isDiskFull = false
  const { version } = await root.stat("a")
  await write(root, "a", "written by a program")
  expect((await again()).version).toEqual(version)
  expect(await read(root, "a")).toBe("written by a program")
  expect(waiting(all)).toEqual([])
})
test("a stage can be tried again when its request was refused", async () => {
  const { all, root } = await begin()
  const stage = await stageOf(root, BODY)
  const old: EntryVersion = { ...(await root.stat("b")).version, content: "0" }
  const options = visible(operation)
  const early = root.replaceFile("b", stage, { ...options, ifVersion: old })
  expect(await errnoOf(early)).toBe(Errno.ESTALE)
  expect(await root.reconcile(operation)).toEqual({ status: "not-committed" })
  await root.replaceFile("b", stage, options)
  expect((await root.reconcile(operation)).status).toBe("committed")
  expect(waiting(all)).toEqual([])
})

/** One more than are remembered. */
const MANY = 257
test("only the last operations are remembered, and older ones are not called undone", async () => {
  const { all, root } = await begin()
  for (let i = 0; i < MANY; i++) await root.replaceFile("a", bytesOf(`${i}`), visible(`${i}`))
  expect(await root.reconcile("earlier")).toEqual({ status: "unknown", reason: "expired" })
  expect(await root.reconcile("never")).toEqual({ status: "unknown", reason: "expired" })
  expect((await root.reconcile("1")).status).toBe("committed")
  expect((await root.reconcile(`${MANY - 1}`)).status).toBe("committed")
  expect(waiting(all)).toEqual([])
})
test("the next page knows all operations that this one remembers", async () => {
  const file = new MemoryFile()
  const { root } = await begin(file)
  // The names of so many records are more than the page reads of a directory in one call.
  const operations = Array.from({ length: 200 }, (_, i) => `${i}`)
  for (const each of operations) await root.replaceFile("a", bytesOf(each), visible(each))
  await root.sync()
  const next = await (await afterCrash(file)).filesystem.root("/")
  const outcomes = await Promise.all(operations.map((each) => next.reconcile(each)))
  expect(outcomes.filter(({ status }) => status !== "committed")).toEqual([])
})
test("a request whose operation is forgotten is a new one, and only its conditions can stop it", async () => {
  const { root } = await begin()
  const { version: ifVersion } = await root.stat("b")
  const requests = {
    a: () => root.replaceFile("a", bytesOf("old"), visible("a")),
    b: () => root.replaceFile("b", bytesOf("old"), { ...visible("b"), ifVersion }),
    c: () => root.replaceFile("c", bytesOf("old"), { ...visible("c"), exclusive: true }),
  }
  const paths = Object.keys(requests)
  for (const ask of Object.values(requests)) await ask()
  for (const path of paths) await root.replaceFile(path, bytesOf("new"), visible(`new ${path}`))
  const after = async (): Promise<string[]> => {
    for (const ask of Object.values(requests)) await errnoOf(ask())
    return Promise.all(paths.map((path) => read(root, path)))
  }
  expect(await after()).toEqual(["new", "new", "new"])
  for (let i = 0; i < MANY; i++) await root.replaceFile("d", bytesOf(`${i}`), visible(`${i}`))
  expect(await errnoOf(requests.b())).toBe(Errno.ESTALE)
  expect(await errnoOf(requests.c())).toBe(Errno.EEXIST)
  expect(await after()).toEqual(["old", "new", "new"])
})
test("volumes in memory remember nothing for later", async () => {
  const { filesystem } = await start()
  const root = await filesystem.root("/")
  expect(root.volume).toBe("0")
  const first = await root.replaceFile("a", bytesOf(BODY), visible(operation))
  expect(await root.replaceFile("a", bytesOf(BODY), visible(operation))).toEqual(first)
  const unknown = { status: "unknown", reason: "unavailable" } as const
  expect(await root.reconcile(operation)).toEqual(unknown)
  expect(await filesystem.reconcile("0", operation)).toEqual(unknown)
  expect(await filesystem.reconcile("no volume", operation)).toEqual(unknown)
  const kept = root.replaceFile("b", bytesOf(BODY), durable("durable"))
  expect(await errnoOf(kept)).toBe(Errno.ENOTSUP)
  expect(await errnoOf(root.stat("b"))).toBe(Errno.ENOENT)
})

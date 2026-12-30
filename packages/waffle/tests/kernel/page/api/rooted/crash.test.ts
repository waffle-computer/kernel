/**
 * The page is gone at any moment. The next one finds the old file or the new one, never a part, and learns which of its
 * requests got through. The disk saves here before every step of the page, so there is a crash after every single change.
 */
import { afterAll, afterEach, expect, test } from "bun:test"
import type { RootedFilesystem } from "../../../../../kernel/page/types/rooted.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import type { PageFiles } from "../../../../../kernel/page/page-files.ts"
import { Head } from "../../../../../kernel/tables/store.ts"
import { Errno as StoreErrno } from "../../../../../kernel/tables/files.ts"
import { MemoryFile } from "../../../../store/memory-file.ts"
import { around } from "../files/around.ts"
import { Disk, errnoOf, type FileRuntime } from "../files/file-runtime.ts"
import {
  afterCrash,
  bytesOf,
  durable,
  endAll,
  holdSaves,
  names,
  read,
  stageOf,
  start,
  visible,
  waiting,
} from "./product.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

afterEach(endAll)

const OLD = "the old contents"
const NEW = "the new contents, which are longer"
const operation = "install"

/** Keeps what a crash would have left after each flush. */
class Crashing extends MemoryFile {
  readonly states: MemoryFile[] = []
  isKept = false
  override flush(): void {
    super.flush()
    if (this.isKept) this.states.push(this.crashed(() => false))
  }
}
/** From here on every step of the page waits until all before it is on the disk. */
function saveBeforeSteps(files: PageFiles): void {
  const patient = files.patient.bind(files)
  files.patient = async (work) => {
    const ticket = files.askSync()
    while (Atomics.load(files.w, Head.SYNC_DONE) - ticket < 0) await Bun.sleep(0)
    return patient(work)
  }
}
async function contents(root: RootedFilesystem): Promise<unknown> {
  const { kind } = await root.stat("a", { follow: false })
  return kind === "symlink" ? "a link" : read(root, "a")
}

interface Case {
  readonly after: string
  readonly isDurable?: boolean
  prepare?(root: RootedFilesystem, all: FileRuntime): Promise<void>
  ask(root: RootedFilesystem): Promise<unknown>
}
const CASES: Readonly<Record<string, Case>> = {
  "a file is replaced durably": {
    after: NEW,
    isDurable: true,
    ask: (root) => root.replaceFile("a", bytesOf(NEW), durable(operation)),
  },
  "a file is replaced": {
    after: NEW,
    ask: (root) => root.replaceFile("a", bytesOf(NEW), visible(operation)),
  },
  "a file is replaced with a stage": {
    after: NEW,
    isDurable: true,
    ask: async (root) => root.replaceFile("a", await stageOf(root, NEW), durable(operation)),
  },
  "a link is put in the place of a file": {
    after: "a link",
    isDurable: true,
    ask: (root) => root.replaceSymlink("a", "b", durable(operation)),
  },
  "a file is replaced behind a program's link": {
    after: NEW,
    prepare: async (root, { filesystem, beside }) => {
      await filesystem.mkdirp("/work/dir")
      expect(beside.user.symlink(".", "/work/dir/link")).toBe(0)
      await root.replaceFile("dir/a", bytesOf(OLD), visible("first of all"))
    },
    ask: (root) => root.replaceFile("dir/link/a", bytesOf(NEW), visible(operation)),
  },
}
/** What the next page finds, and that it can make the same request once more. */
async function look(
  file: MemoryFile,
  { after, prepare, ask }: Case,
): Promise<"committed" | "not-committed"> {
  // The one before it is gone.
  await endAll()
  const all = await start({ disk: Disk.CALM, file })
  const root = await all.filesystem.root(prepare ? "/work" : "/system")
  const folder = prepare ? await all.filesystem.root("/work/dir") : root
  const found = await contents(folder)
  expect([OLD, after]).toContain(found as string)
  const outcome = await root.reconcile(operation)
  if (outcome.status === "unknown") throw new Error("It has to know")
  expect([found, outcome.status]).toEqual([found, found === after ? "committed" : "not-committed"])
  const version = (await folder.stat("a", { follow: false })).version
  if (outcome.status === "committed") expect(outcome.receipt.version).toEqual(version)
  expect(waiting(all)).toEqual([])
  await ask(root)
  expect(await contents(folder)).toBe(after)
  const now = (await folder.stat("a", { follow: false })).version
  if (outcome.status === "committed") expect(now).toEqual(version)
  expect(waiting(all)).toEqual([])
  return outcome.status
}
for (const [what, one] of Object.entries(CASES))
  test(`${what}, and the page is gone at any moment`, async () => {
    const file = new Crashing()
    const all = await start({ disk: Disk.CALM, file })
    const { filesystem, files } = all
    await filesystem.mkdirp("/system")
    const root = await filesystem.root(one.prepare ? "/work" : "/system")
    await one.prepare?.(root, all)
    if (!one.prepare) await root.replaceFile("a", bytesOf(OLD), visible("first of all"))
    await root.sync()
    file.isKept = true
    saveBeforeSteps(files)
    await one.ask(root)
    const count = file.states.length
    if (!one.isDurable) await root.sync()
    const outcomes: string[] = []
    for (const state of file.states.splice(0)) outcomes.push(await look(new MemoryFile(state), one))
    // Once it got through, it stays so, and a durable one has got through when its caller hears of it.
    expect(outcomes.toSorted().toReversed()).toEqual(outcomes)
    expect(outcomes[0]).toBe("not-committed")
    expect(outcomes.at(-1)).toBe("committed")
    if (one.isDurable) expect(outcomes[count - 1]).toBe("committed")
    // At least the new file, its record and its name.
    expect(count).toBeGreaterThan(2)
  })

test("requests one after another each have their own answer after a crash", async () => {
  const file = new Crashing()
  const all = await start({ disk: Disk.CALM, file })
  const root = await all.filesystem.root("/")
  const ids = ["one", "two", "three"]
  file.isKept = true
  saveBeforeSteps(all.files)
  for (const id of ids) await root.replaceFile("a", bytesOf(id), visible(id))
  await root.sync()
  const seen = new Set<string>()
  for (const state of file.states.splice(0)) {
    await endAll()
    const next = await start({ disk: Disk.CALM, file: new MemoryFile(state) })
    const again = await next.filesystem.root("/")
    const done: string[] = []
    for (const id of ids) if ((await again.reconcile(id)).status === "committed") done.push(id)
    // In their order, and the file is as the last one of them left it.
    expect(done).toEqual(ids.slice(0, done.length))
    const last = done.at(-1)
    if (last) expect(await read(again, "a")).toBe(last)
    else expect(await errnoOf(again.stat("a"))).toBe(Errno.ENOENT)
    seen.add(done.join())
  }
  expect(Array.from(seen)).toEqual(["", "one", "one,two", "one,two,three"])
})

/** Leave both the record and the waiting file for a later cleanup. */
async function leaveRefusedRecord(all: FileRuntime, root: RootedFilesystem): Promise<void> {
  const { files } = all
  let blocked = false
  const restoreMove = around(files, "rename", () => -StoreErrno.ACCES)
  const restoreRemoval = around(files, "unlink", (call, { given, isInRust }) => {
    const name = given[isInRust ? 0 : 1]
    if (typeof name !== "string" || !name.startsWith("r")) return call()
    blocked = true
    return -StoreErrno.IO
  })
  try {
    const write = root.replaceFile("never", bytesOf("never"), visible("never"))
    expect(await errnoOf(write)).toBe(Errno.EACCES)
    expect(blocked).toBe(true)
  } finally {
    restoreRemoval()
    restoreMove()
  }
}

async function checkRefusal(file: MemoryFile): Promise<void> {
  const next = await afterCrash(file)
  const root = await next.filesystem.root("/")
  expect(await errnoOf(root.stat("never"))).toBe(Errno.ENOENT)
  expect(await root.reconcile("never")).toEqual({ status: "not-committed" })
  expect(waiting(next)).toEqual([])
}

test("a prepared replacement cleans up a refusal that happened while it waited", async () => {
  const file = new MemoryFile()
  const all = await start({ disk: Disk.CALM, file })
  const root = await all.filesystem.root("/")
  await root.replaceFile("taken", bytesOf(OLD), durable("old"))
  const beforeMove = holdSaves(all)
  const options = { ...durable("prepared"), exclusive: true }
  const prepared = errnoOf(root.replaceFile("taken", bytesOf(NEW), options))
  await beforeMove(prepared, async () => {
    await leaveRefusedRecord(all, root)
    expect(waiting(all)).toHaveLength(2)
  })
  expect(await prepared).toBe(Errno.EEXIST)
  await root.sync()
  await checkRefusal(file)
})

test("a crash during deferred cleanup never turns a refusal into a commit", async () => {
  const file = new Crashing()
  const all = await start({ disk: Disk.CALM, file })
  const root = await all.filesystem.root("/")
  await leaveRefusedRecord(all, root)
  expect(waiting(all)).toHaveLength(1)
  await root.sync()
  file.isKept = true
  saveBeforeSteps(all.files)
  await root.replaceFile("next", bytesOf(NEW), durable("next"))
  const states = file.states.splice(0)
  expect(states.length).toBeGreaterThan(3)
  for (const state of states) await checkRefusal(state)
})

const LIMIT = 256
const AREA = ".waffle-replace"
const expired = { status: "unknown", reason: "expired" } as const
async function full(file: MemoryFile) {
  const all = await start({ disk: Disk.CALM, file })
  const root = await all.filesystem.root("/")
  const first = await root.replaceFile("a", bytesOf(OLD), visible("A"))
  const second = await root.replaceFile("a", bytesOf(NEW), visible("B"))
  for (let i = 2; i < LIMIT; i++) await root.replaceSymlink("other", "a", visible(String(i)))
  await root.sync()
  return { all, root, first, second }
}

test("a refused exclusive write leaves all 256 receipts and a retry cannot undo a newer write", async () => {
  const file = new MemoryFile()
  const { root, first, second } = await full(file)
  const refused = root.replaceFile("a", bytesOf("refused"), { ...visible("C"), exclusive: true })
  expect(await errnoOf(refused)).toBe(Errno.EEXIST)
  await root.sync()
  const next = await (await afterCrash(file)).filesystem.root("/")
  const outcome = await next.reconcile("A")
  const replay = await next.replaceFile("a", bytesOf(OLD), durable("A"))
  expect([outcome.status, replay.version, await read(next, "a")]).toEqual([
    "committed",
    first.version,
    NEW,
  ])
  expect((await next.stat("a")).version).toEqual(second.version)
  expect(await next.reconcile("C")).toEqual({ status: "not-committed" })
  expect(await names(next, AREA)).toHaveLength(LIMIT)
})

test("only the move of a 257th file expires the first receipt at every crash point", async () => {
  const file = new Crashing()
  const { all, root, first, second } = await full(file)
  file.isKept = true
  saveBeforeSteps(all.files)
  const last = await root.replaceFile("last", bytesOf("last"), durable("last"))
  const seen = new Set<string>()
  for (const state of file.states.splice(0)) {
    const next = await (await afterCrash(state)).filesystem.root("/")
    const entries = await names(next, AREA)
    const records = entries.filter((name) => name.startsWith("r")).length
    const moved = (await names(next, ".")).includes("last")
    seen.add([records, moved, entries.includes("forgotten")].join())
    const oldest = await next.reconcile("A")
    const latest = await next.reconcile("last")
    if (moved) {
      expect(oldest).toEqual(expired)
      expect(latest).toMatchObject({ status: "committed", receipt: { version: last.version } })
      expect(await read(next, "last")).toBe("last")
    } else {
      expect(oldest).toMatchObject({ status: "committed", receipt: { version: first.version } })
      expect(latest).toEqual({ status: "not-committed" })
    }
    expect(await next.reconcile("B")).toMatchObject({ receipt: { version: second.version } })
    expect(await read(next, "a")).toBe(NEW)
    const left = await names(next, AREA)
    expect(left.filter((name) => name.startsWith("r"))).toHaveLength(LIMIT)
    expect(left.filter((name) => name.startsWith("s"))).toEqual([])
    expect(left.includes("forgotten")).toBe(moved)
  }
  expect(Array.from(seen)).toEqual([
    "256,false,false",
    "257,false,false",
    "257,true,false",
    "257,true,true",
    "256,true,true",
  ])
})

test("concurrent replacements expire in the order in which they got their names", async () => {
  const file = new MemoryFile()
  const { root } = await full(file)
  const ids = ["first", "second", "third", "fourth"]
  const moved = await Promise.all(
    ids.map((id, i) => root.replaceFile("a", bytesOf(id), i % 2 ? visible(id) : durable(id))),
  )
  const last = await read(root, "a")
  const version = moved[ids.indexOf(last)]!.version
  expect((await root.stat("a")).version).toEqual(version)
  expect(await names(root, AREA)).toHaveLength(LIMIT + 1)
  expect(await root.reconcile("3")).toEqual(expired)
  expect((await root.reconcile("4")).status).toBe("committed")
  for (let i = 1; i < LIMIT; i++) await root.replaceSymlink("other", "a", visible(`later ${i}`))
  await root.sync()
  const next = await (await afterCrash(file)).filesystem.root("/")
  for (const id of ids) {
    const found = await next.reconcile(id)
    if (id === last) expect(found).toMatchObject({ status: "committed", receipt: { version } })
    else expect(found).toEqual(expired)
  }
  expect(await read(next, "a")).toBe(last)
  expect(await names(next, AREA)).toHaveLength(LIMIT + 1)
})

test("a failed eviction preserves the published answer and blocks further growth", async () => {
  const file = new MemoryFile()
  const { all, root } = await full(file)
  let attempts = 0
  const restore = around(all.files, "unlink", (call, { given, isInRust }) => {
    const name = given[isInRust ? 0 : 1]
    if (typeof name !== "string" || !name.startsWith("r")) return call()
    attempts++
    return -StoreErrno.IO
  })
  const ask = () => root.replaceFile("a", bytesOf("published"), durable("last"))
  try {
    const { version } = await ask()
    expect((await ask()).version).toEqual(version)
    expect(await root.reconcile("A")).toEqual(expired)
    for (const id of ["one", "two"])
      expect(await errnoOf(root.replaceFile("a", bytesOf(id), visible(id)))).toBe(Errno.EIO)
    expect(attempts).toBeGreaterThan(1)
    expect(await read(root, "a")).toBe("published")
    expect(await names(root, AREA)).toHaveLength(LIMIT + 2)
    expect(waiting(all)).toEqual([])
  } finally {
    restore()
  }
  await root.replaceSymlink("other", "a", durable("next"))
  expect(await names(root, AREA)).toHaveLength(LIMIT + 1)
  const next = await (await afterCrash(file)).filesystem.root("/")
  expect(await next.reconcile("B")).toEqual(expired)
  expect((await next.reconcile("last")).status).toBe("committed")
})

test("a replacement between two restarts remains newer than the first 256", async () => {
  const file = new MemoryFile()
  await full(file)
  const saved = new MemoryFile(file.crashed(() => false))
  await endAll()
  const { filesystem } = await start({ disk: Disk.CALM, file: saved })
  const second = await filesystem.root("/")
  const { version } = await second.replaceFile("a", bytesOf("between"), durable("between"))
  const third = await (await afterCrash(saved)).filesystem.root("/")
  await third.replaceSymlink("other", "a", durable("after"))
  expect(await third.reconcile("B")).toEqual(expired)
  expect((await third.reconcile("2")).status).toBe("committed")
  expect(await third.reconcile("between")).toMatchObject({ receipt: { version } })
})

test("a full disk after the 257th move still answers for the last 256 operations", async () => {
  const file = new MemoryFile()
  const { all, root } = await full(file)
  let refused = 0
  const refuseMarker = (runtime: FileRuntime, errno: number) =>
    around(runtime.files, "symlink", (call, { given }) => {
      if (given[0] !== "forgotten") return call()
      refused++
      return -errno
    })
  const restore = refuseMarker(all, StoreErrno.NOSPC)
  const { version } = await root
    .replaceFile("last", bytesOf("last"), durable("last"))
    .finally(restore)
  expect(refused).toBe(1)
  expect(await root.reconcile("A")).toEqual(expired)
  const next = await afterCrash(file)
  const again = await next.filesystem.root("/")
  // Only a lack of space defers the marker. A disk error must reach the caller.
  const stopError = refuseMarker(next, StoreErrno.IO)
  expect(await errnoOf(again.reconcile("last").finally(stopError))).toBe(Errno.EIO)
  const stop = refuseMarker(next, StoreErrno.NOSPC)
  try {
    expect(await again.reconcile("last")).toMatchObject({ receipt: { version } })
    expect(await again.reconcile("A")).toEqual(expired)
    expect(await errnoOf(again.replaceSymlink("other", "a", visible("extra")))).toBe(Errno.ENOSPC)
    expect(refused).toBeGreaterThan(2)
    expect(waiting(next)).toEqual([])
  } finally {
    stop()
  }
  await again.replaceSymlink("other", "a", visible("extra"))
  expect(await again.reconcile("B")).toEqual(expired)
  expect(await names(again, AREA)).toHaveLength(LIMIT + 1)
})

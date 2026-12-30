/** How concurrent replacements share the disk and what order a new page finds. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { MemoryFile } from "../../../../store/memory-file.ts"
import { Head, StoreErrno } from "../../../core.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { around, onceAfter } from "../files/around.ts"
import { chooseForFile } from "../../../scene.ts"
import { Disk, errnoOf } from "../files/file-runtime.ts"
import {
  afterCrash,
  bytesOf,
  durable,
  endAll,
  names,
  read,
  start,
  textOf,
  visible,
  waiting,
} from "./product.ts"

await chooseForFile(afterAll)
afterEach(endAll)

const LIMIT = 256
const HANG_MS = 10_000
const BATCH = 50

test(
  "a visible replacement passes a durable one waiting for the disk and expires first after restart",
  async () => {
    const file = new MemoryFile()
    const { filesystem, files } = await start({ disk: Disk.CALM, file })
    const root = await filesystem.root("/")
    await root.replaceFile("a", bytesOf("old"), durable("old"))
    const ask = files.askSync.bind(files)
    const waiting = Promise.withResolvers<boolean>()
    // Hold the first ticket until the visible write is complete. Only the test issues it.
    files.askSync = () => {
      files.askSync = ask
      waiting.resolve(true)
      return Atomics.load(files.w, Head.SYNC_WANT) + 1
    }
    const slow = root.replaceFile("a", bytesOf("slow"), durable("slow"))
    const timeout = setTimeout(ask, HANG_MS)
    try {
      expect(await Promise.race([waiting.promise, slow.then(() => false)])).toBe(true)
      await root.replaceFile("a", bytesOf("quick"), visible("quick"))
      expect(await read(root, "a")).toBe("quick")
    } finally {
      clearTimeout(timeout)
      ask()
    }
    const { version } = await slow
    expect(await read(root, "a")).toBe("slow")
    const next = await (await afterCrash(file)).filesystem.root("/")
    expect((await next.stat("a")).version).toEqual(version)
    for (let i = 1; i < LIMIT; i++) await next.replaceSymlink("other", "a", visible(String(i)))
    expect(await next.reconcile("quick")).toEqual({ status: "unknown", reason: "expired" })
    expect(await next.reconcile("slow")).toMatchObject({
      status: "committed",
      receipt: { version },
    })
  },
  HANG_MS * 2,
)

test(
  "a second file can be staged but cannot move between a record and its move",
  async () => {
    const all = await start({ disk: Disk.CALM, file: new MemoryFile() })
    const { files } = all
    const root = await all.filesystem.root("/")
    const patient = files.patient.bind(files)
    const recorded = Promise.withResolvers<boolean>()
    const resume = Promise.withResolvers<void>()
    // The first link is the record. Stop before the next step takes the lock to rename the file.
    onceAfter(files, "symlink", () => {
      files.patient = async (work) => {
        files.patient = patient
        recorded.resolve(true)
        await resume.promise
        return patient(work)
      }
    })
    const first = root.replaceFile("a", bytesOf("first"), visible("first"))
    expect(await Promise.race([recorded.promise, first.then(() => false)])).toBe(true)
    const staged = Promise.withResolvers<boolean>()
    onceAfter(files, "symlink", () => staged.resolve(true))
    const second = root.replaceSymlink("a", "other", visible("second"))
    const timeout = setTimeout(resume.resolve, HANG_MS)
    try {
      expect(await Promise.race([staged.promise, second.then(() => false)])).toBe(true)
      await root.sync()
      expect(waiting(all)).toHaveLength(2)
    } finally {
      clearTimeout(timeout)
      resume.resolve()
    }
    await Promise.all([first, second])
    expect(textOf(await root.readlink("a"))).toBe("other")
  },
  HANG_MS * 2,
)

test("a batch of durable replacements shares two commits and records a distinct order for each move", async () => {
  const file = new MemoryFile()
  const { filesystem } = await start({ disk: Disk.CALM, file })
  const root = await filesystem.root("/")
  const before = await root.replaceFile("warm", bytesOf("warm"), durable("warm"))
  const ids = Array.from({ length: BATCH }, (_, i) => String(i))
  const done = await Promise.all(ids.map((id) => root.replaceFile(id, bytesOf(id), durable(id))))
  const commits = new Set(done.map(({ receipt }) => receipt.commit - before.receipt.commit))
  expect(commits).toEqual(new Set([2n]))
  const next = await (await afterCrash(file)).filesystem.root("/")
  for (const id of ids) expect(await read(next, id)).toBe(id)
  // Directory order can hide ties when the next page sorts the records.
  const area = ".waffle-replace"
  const orders = new Set<string>()
  for (const name of await names(next, area)) {
    const record = textOf(await next.readlink(`${area}/${name}`))
    orders.add(record.split("\n")[0]!)
  }
  expect(orders.size).toBe(BATCH + 1)
})

test("failed saves cannot pile up waiting files when removal also fails", async () => {
  const file = new MemoryFile()
  const all = await start({ disk: Disk.CALM, file })
  const root = await all.filesystem.root("/")
  await root.replaceFile("a", bytesOf("saved"), durable("original"))
  const write = (id: string) => root.replaceFile("a", bytesOf(id), durable(id))
  const restore = around(all.files, "unlink", () => -StoreErrno.IO)
  file.isDiskFull = true
  try {
    expect(await errnoOf(write("first"))).toBe(Errno.ENOSPC)
    expect(waiting(all)).toHaveLength(1)
    expect(await errnoOf(write("second"))).toBe(Errno.EIO)
    expect(waiting(all)).toHaveLength(1)
    expect(await read(root, "a")).toBe("saved")
  } finally {
    file.isDiskFull = false
    restore()
  }
  await write("second")
  expect(waiting(all)).toEqual([])
  expect(await read(root, "a")).toBe("second")
})

/** A file opened on the page belongs to the selected kernel until its last close. */
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test"
import { Pending } from "../../../kernel/late/pending.ts"
import { sourceOf } from "../../../kernel/late/source.ts"
import { ActsAs, type PageFilesInRust } from "../../../kernel/core.ts"
import { Steps } from "../../../kernel/page/own/files/steps.ts"
import { PageStore } from "../../../kernel/page/own/store.ts"
import { fillOnPage } from "../../../kernel/page/own/fill-on-page.ts"
import { Errno as StoreErrno, ROOT_INO } from "../../../kernel/tables/files.ts"
import { PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { DiskState, Head, PAGE } from "../../../kernel/tables/store.ts"
import { Errno } from "../../../vfs/errno.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { Files, Kernel } from "../core.ts"
import { Core } from "../core/builds.ts"
import { handlesOf } from "../audit/handles.ts"
import { emptyPage } from "./page-store.ts"
import { chooseForFile } from "../scene.ts"
import { Disk, errnoOf } from "./api/files/file-runtime.ts"
import { optionsFor } from "./api/late-files/reader.ts"
import { afterCrash, bytesOf, durable, endAll, read, start } from "./api/rooted/product.ts"

const selected = await chooseForFile(afterAll)
const inRust = selected !== Core.TYPESCRIPT
const rustOnly = test.skipIf(!inRust)
afterEach(endAll)

function forbidden(): never {
  throw new Error("a page file call reached the comparison store")
}

/** Report a late error after the kernel has released the descriptor. */
function failClose(rust: PageFilesInRust) {
  const close = rust.close.bind(rust)
  return spyOn(rust, "close").mockImplementationOnce((handle) => {
    expect(close(handle)).toBe(0)
    return -StoreErrno.IO
  })
}

test("a page can write and read without a Worker or a disk", async () => {
  const { page, files } = emptyPage()
  expect(page instanceof Kernel).toBe(!inRust)
  expect(files instanceof Files).toBe(!inRust)
  const { contents } = new PageStore(files)
  const before = handlesOf(files)
  const bytes = bytesOf("a page file")
  await contents.write("/first", bytes)
  expect(await contents.read("/first")).toEqual(bytes)
  expect(handlesOf(files)).toEqual(before)
})

const WAKE_HANG_MS = 10_000

test("a sync ticket names this request and wakes the disk", async () => {
  const { files } = emptyPage()
  const { w } = files
  const want = w[Head.SYNC_WANT]!
  const wake = w[Head.DISK_WAKE]!
  Atomics.store(w, Head.DISK_IDLE, DiskState.IDLE)
  const waiting = Atomics.waitAsync(w, Head.DISK_WAKE, wake, WAKE_HANG_MS)
  const ticket = files.askSync()
  expect(await waiting.value).toBe("ok")
  expect(ticket).toBe(want + 1)
  expect(w[Head.SYNC_WANT]).toBe(ticket)
  expect(w[Head.DISK_WAKE]).toBe(wake + 1)
  expect(w[Head.DISK_IDLE]).toBe(DiskState.AWAKE)
})

test("the selected owner publishes bytes and a durable receipt that survive reopen", async () => {
  const disk = new MemoryFile()
  const { kernel, files, filesystem } = await start({ disk: Disk.CALM, file: disk })
  expect(kernel instanceof Kernel).toBe(!inRust)
  expect(files instanceof Files).toBe(!inRust)
  expect(files.inRust !== undefined).toBe(inRust)
  expect(files.lock.mayPark).toBe(false)
  if (inRust) expect(files.lock).toBe(kernel.mutex)
  const traps = inRust
    ? [
        spyOn(Files.prototype, "patient").mockImplementation(forbidden),
        spyOn(Files.prototype, "open").mockImplementation(forbidden),
        spyOn(Files.prototype, "write").mockImplementation(forbidden),
        spyOn(Files.prototype, "close").mockImplementation(forbidden),
        spyOn(Files.prototype, "askSync").mockImplementation(forbidden),
      ]
    : []
  const { w } = files
  const want = w[Head.SYNC_WANT]!
  const wake = w[Head.DISK_WAKE]!
  const operation = "publish"
  const text = "bytes that the disk must keep"
  const publish = async () => {
    const root = await filesystem.root("/work")
    const result = await root.replaceFile("data", bytesOf(text), durable(operation))
    expect(result.receipt).toMatchObject({ kind: "durable", effect: "published" })
    expect(await read(root, "data")).toBe(text)
    expect(w[Head.SYNC_WANT]).toBeGreaterThan(want)
    expect(w[Head.SYNC_DONE]).toBe(w[Head.SYNC_WANT])
    expect(w[Head.DISK_WAKE]).toBeGreaterThan(wake)
    await root.close()
    return result.version
  }
  const version = await publish().finally(() => {
    for (const trap of traps) trap.mockRestore()
  })
  const next = await (await afterCrash(disk)).filesystem.root("/work")
  expect(await read(next, "data")).toBe(text)
  expect(await next.reconcile(operation)).toMatchObject({
    status: "committed",
    receipt: { version },
  })
  await next.close()
})

rustOnly("a short write reports its prefix, a failed close releases the handle once", async () => {
  const { files, filesystem, open } = await start()
  const rust = files.inRust!
  const root = await filesystem.root("/work")
  const before = open()
  const file = await root.open("data", { create: true, access: "readwrite" })
  expect(open()).toBe(before + 1)
  const write = rust.write.bind(rust)
  const writing = spyOn(rust, "write")
    .mockImplementationOnce((handle, bytes, at) => write(handle, bytes.subarray(0, 2), at))
    .mockReturnValueOnce(-StoreErrno.NOSPC)
    .mockReturnValueOnce(0)
  try {
    expect(await file.write(bytesOf("abc"))).toBe(2)
    expect(await errnoOf(file.write(bytesOf("x")))).toBe(Errno.EIO)
    expect(writing).toHaveBeenCalledTimes(3)
  } finally {
    writing.mockRestore()
  }
  expect(await file.write(bytesOf("d"))).toBe(1)
  const closing = failClose(rust)
  try {
    expect(await errnoOf(file.close())).toBe(Errno.EIO)
    await file.close()
    expect(closing).toHaveBeenCalledTimes(1)
  } finally {
    closing.mockRestore()
  }
  expect(open()).toBe(before)
  expect(await read(root, "data")).toBe("abd")
  await root.close()
})

test.each([
  ["a stale source", "old", 0],
  ["the wrong length", "", -StoreErrno.IO],
])("an empty image stays pending after a fill with %s", async (_reason, sourceText, expected) => {
  const tool = bytesOf("")
  const { files, open } = await start({ tool })
  const before = open()
  const { stat } = (await new Steps(files).findWhole(ROOT_INO, "/bin/tool", false))!
  const source = await sourceOf(tool)
  expect(stat.size).toBe(0)
  expect(stat.source).toEqual(source)
  const fill = fillOnPage(files)
  expect(await fill(stat.row, await sourceOf(bytesOf(sourceText)), bytesOf("old"))).toBe(expected)
  expect(files.isElsewhere(stat.row)).toBe(true)
  expect(await fill(stat.row, source, tool)).toBe(0)
  expect(files.isElsewhere(stat.row)).toBe(false)
  expect(open()).toBe(before)
})

test.each([
  ["an empty image", { image: "", source: "", reply: "", expected: -StoreErrno.NOSPC }],
  [
    "a nonempty image with a stale source",
    { image: "new", source: "old", reply: "old", expected: 0 },
  ],
  [
    "a nonempty image with the wrong length",
    { image: "new", source: "new", reply: "longer", expected: -StoreErrno.IO },
  ],
])("%s stays pending on a full disk", async (_what, { image, source, reply, expected }) => {
  const tool = bytesOf(image)
  const { files, filesystem } = await start({ disk: Disk.CALM, tool })
  const { stat } = (await new Steps(files).findWhole(ROOT_INO, "/bin/tool", false))!
  const fill = fillOnPage(files)
  const supplied = await sourceOf(bytesOf(source))
  const { w } = files
  await filesystem.sync()
  w[Head.FULL_AT] = w[Head.CHANGES]!
  w[Head.FULL] = StoreErrno.NOSPC
  try {
    expect(await fill(stat.row, supplied, bytesOf(reply))).toBe(expected)
    expect(files.isElsewhere(stat.row)).toBe(true)
  } finally {
    w[Head.FULL] = 0
  }
  expect(await fill(stat.row, stat.source, tool)).toBe(0)
  expect(files.isElsewhere(stat.row)).toBe(false)
  expect(await filesystem.readFile("/bin/tool")).toEqual(tool)
})

rustOnly("an aborted copy returns the held pages before the next file call", async () => {
  const { files, filesystem, kernel, open } = await start()
  const root = await filesystem.root("/work")
  const text = "x".repeat(PAGE + 1)
  const bytes = bytesOf(text)
  const source = await sourceOf(bytes)
  await root.createPending("data", await optionsFor(text))
  const { stat } = (await new Steps(files).findWhole(ROOT_INO, "/work/data", false))!
  const { row } = stat
  const contents = mock(async () => bytes)
  const fill = fillOnPage(files)
  const pending = new Pending(kernel, files, { contents }, fill)
  const stop = new AbortController()
  const before = open()
  const { w } = files
  const free = w[Head.PAGES_LEFT]
  const held = Head.HELD + PAGE_OWNER
  const aborted = new Error("interrupted while copying")
  const copy = spyOn(bytes, "subarray").mockImplementationOnce(() => {
    stop.abort(aborted)
    expect(w[held]).toBeGreaterThan(0)
    throw aborted
  })
  try {
    const filling = pending.bringContents(row, source, stop.signal, { bytes })
    await expect(filling).rejects.toBe(aborted)
    expect(copy).toHaveBeenCalledTimes(1)
  } finally {
    copy.mockRestore()
  }
  expect(w[held]).toBe(0)
  expect(w[Head.PAGES_LEFT]).toBe(free)
  expect(open()).toBe(before)
  const signal = new AbortController().signal
  const wrong = await sourceOf(bytesOf("other"))
  expect(await pending.bringContents(row, wrong, signal)).toBe(0)
  expect(contents).not.toHaveBeenCalled()
  // A stale answer that arrives after the hold must also leave the file pending.
  expect(await fill(row, wrong, bytes)).toBe(0)
  expect(files.isElsewhere(row)).toBe(true)
  expect(open()).toBe(before)
  const rust = files.inRust!
  const closing = failClose(rust)
  try {
    expect(await pending.bringContents(row, source, signal)).toBe(-StoreErrno.IO)
    expect(closing).toHaveBeenCalledTimes(1)
  } finally {
    closing.mockRestore()
  }
  expect(contents).toHaveBeenCalledTimes(1)
  expect(files.isElsewhere(row)).toBe(false)
  expect(await read(root, "data")).toBe(text)
  expect(open()).toBe(before)
  await root.close()
})

rustOnly(
  "aborting between committed parts leaves the original file pending for a fresh fill",
  async () => {
    const { files, filesystem, open, kernel } = await start({ disk: Disk.CALM, pages: 256 })
    const rust = files.inRust!
    const root = await filesystem.root("/work")
    const text = "a".repeat(2 * 1024 * 1024) + "end"
    await root.createPending("data", await optionsFor(text))
    const { stat } = (await new Steps(files).findWhole(ROOT_INO, "/work/data", false))!
    const before = open()
    const pending = new Pending(kernel, files, {}, fillOnPage(files))
    const stop = new AbortController()
    const aborted = new Error("cancel after the first part")
    const fill = rust.fill.bind(rust)
    const progress = spyOn(rust, "fill").mockImplementation((part, contents) => {
      const next = fill(part, contents)
      if (next !== undefined && next > 0) stop.abort(aborted)
      return next
    })
    const bytes = bytesOf(text)
    try {
      const filling = pending.bringContents(stat.row, stat.source, stop.signal, { bytes })
      await expect(filling).rejects.toBe(aborted)
      expect(progress).toHaveBeenCalled()
    } finally {
      progress.mockRestore()
    }
    expect(open()).toBe(before)
    expect(files.w[Head.HELD + PAGE_OWNER]).toBe(0)
    expect(files.isElsewhere(stat.row)).toBe(true)
    // Queue a real rename behind the first committed part and ahead of the next one.
    let move: Promise<number> | undefined
    const rename = (): number => {
      expect(files.isElsewhere(stat.row)).toBe(true)
      return rust.sure(rust.rename("/work/data", "/work/moved", { acts: ActsAs.Itself }))
    }
    const moving = spyOn(rust, "fill").mockImplementation((part, contents) => {
      const next = fill(part, contents)
      if (next !== undefined && next > 0) move ??= files.patient(rename)
      return next
    })
    try {
      const signal = new AbortController().signal
      expect(await pending.bringContents(stat.row, stat.source, signal, { bytes })).toBe(0)
      if (!move) throw new Error("The fill did not yield between parts")
      expect(Math.abs(await move)).toBe(0)
    } finally {
      moving.mockRestore()
    }
    expect((await root.stat("moved")).ino).toBe(BigInt(stat.ino))
    expect(await read(root, "moved", bytes.length)).toBe(text)
    expect(open()).toBe(before)
    await root.close()
  },
)

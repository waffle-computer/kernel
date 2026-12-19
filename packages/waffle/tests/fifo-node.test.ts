import { FifoPage } from "./fixtures/fifo-page.js"
import { afterEach, expect, test } from "bun:test"
import { OpenAccess } from "../core/open-access.js"
import { PipeDirection } from "../core/slot-kind.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { FifoTable, type FifoAccess, type FifoEnd } from "../vfs/kernel/fifo.js"
import { fifoInstallOptions, openFifoDescription } from "../vfs/kernel/fifo-open.js"
import { ProcessFdTable } from "../vfs/kernel/ofd.js"
import type { VfsOpenFile } from "../vfs/ofd.js"

// The kernel's FIFO nodes against real pipes, with a page that makes them on request: the open
// rules, cancellation, and the one release that returns a pipe once no end holds it.
const HANG_CAP_MS = 5_000

const pages: FifoPage[] = []
afterEach(() => {
  for (const page of pages.splice(0)) page.dispose()
})

function fifo() {
  const page = new FifoPage()
  pages.push(page)
  let nextUser = 1n
  const table = new FifoTable(
    () => page,
    () => nextUser++,
  )
  let closed = 0
  let heldClose: Promise<void> | undefined
  // Each open hands the table its own reference to the FIFO's inode.
  const inode = () =>
    ({
      mountId: 1,
      inode: 7n,
      close: () => {
        closed++
        const held = heldClose
        heldClose = undefined
        return held ?? Promise.resolve()
      },
    }) as unknown as VfsOpenFile
  const open = (
    access: FifoAccess,
    nonBlock = false,
    signal = new AbortController().signal,
    authorize?: () => void,
  ) => table.open(inode(), { access, nonBlock, opener: 1, signal, authorize })
  /** The next inode close waits for `until`, as a real close waits on its mount. */
  const holdNextClose = (until: Promise<void>) => {
    heldClose = until
  }
  return { page, table, inode, open, closed: () => closed, holdNextClose }
}

async function settled<T>(promise: Promise<T>): Promise<"pending" | T> {
  return Promise.race([promise, new Promise<"pending">((r) => setTimeout(() => r("pending"), 20))])
}

/** `promise`, or a rejection once the hang cap passes. */
function within<T>(promise: Promise<T>, what: string): Promise<T> {
  const cap = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error(`${what} within ${HANG_CAP_MS} ms`)), HANG_CAP_MS),
  )
  return Promise.race([promise, cap])
}

async function eventually(probe: () => boolean): Promise<void> {
  const deadline = Date.now() + HANG_CAP_MS
  while (!probe() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 2))
  expect(probe()).toBe(true)
}

function errnoOf(error: unknown): number | undefined {
  return error instanceof VfsErrnoError ? error.errno : undefined
}

const close = (end: FifoEnd) => end.release(Promise.resolve())

test("a blocking reader parks until a writer arrives, and the last close returns the pipe", async () => {
  const { page, table, open, closed } = fifo()
  const reader = open(OpenAccess.READ)
  expect(await settled(reader)).toBe("pending")
  const writer = await open(OpenAccess.WRITE)
  const committed = await reader
  expect(committed.ring(PipeDirection.READ)).toBeDefined()
  expect(committed.ring(PipeDirection.WRITE)).toBeUndefined()
  expect(writer.ring(PipeDirection.WRITE)).toBeDefined()
  expect(page.created).toBe(1)
  void close(writer)
  void close(committed)
  await eventually(() => page.endedUsers.length === 1 && table.size === 0)
  // The node kept one inode reference and closed the duplicate at once.
  expect(closed()).toBe(2)
})

test("a cancelled parked reader gets EINTR and the node lets the pipe go", async () => {
  const { page, table, open } = fifo()
  const cancel = new AbortController()
  const reader = open(OpenAccess.READ, false, cancel.signal).catch(errnoOf)
  expect(await settled(reader)).toBe("pending")
  cancel.abort()
  expect(await reader).toBe(Errno.EINTR)
  await eventually(() => page.endedUsers.length === 1 && table.size === 0)
  expect(page.faults).toEqual([])
})

test("an opener cancelled during CREATE returns at once, and the pipe it started is let go", async () => {
  const { page, table, open } = fifo()
  let release!: () => void
  page.gate = new Promise((resolve) => (release = resolve))
  const cancel = new AbortController()
  const reader = open(OpenAccess.READ, false, cancel.signal).catch(errnoOf)
  cancel.abort()
  expect(await reader).toBe(Errno.EINTR)
  expect(table.size).toBe(1)
  release()
  await eventually(() => page.endedUsers.length === 1 && table.size === 0)
  expect(page.created).toBe(1)
  // The next open makes a fresh pipe.
  page.gate = undefined
  const both = await open(OpenAccess.READWRITE)
  expect(page.created).toBe(2)
  void close(both)
  await eventually(() => page.endedUsers.length === 2)
})

test("a nonblocking writer with no reader fails ENXIO before any CREATE", async () => {
  const { page, table, open } = fifo()
  expect(await open(OpenAccess.WRITE, true).catch(errnoOf)).toBe(Errno.ENXIO)
  expect(page.created).toBe(0)
  await eventually(() => table.size === 0)
})

test("a nonblocking reader commits alone and hides its hangup until a writer arrives", async () => {
  const { open } = fifo()
  const reader = await open(OpenAccess.READ, true)
  expect(reader.hidesHangup()).toBe(true)
  const writer = await open(OpenAccess.WRITE, true)
  expect(reader.hidesHangup()).toBe(false)
  void close(writer)
  void close(reader)
})

test("O_RDWR never parks and releases readers and writers parked on either side", async () => {
  const { page, open } = fifo()
  const reader = open(OpenAccess.READ)
  expect(await settled(reader)).toBe("pending")
  const both = await open(OpenAccess.READWRITE)
  expect(both.ring(PipeDirection.READ)).toBeDefined()
  expect(both.ring(PipeDirection.WRITE)).toBeDefined()
  const parkedReader = await reader
  const writer = await open(OpenAccess.WRITE)
  for (const end of [both, parkedReader, writer]) void close(end)
  await eventually(() => page.endedUsers.length === 1)
})

test("a peer that opens and closes again still releases a parked opener", async () => {
  const { open } = fifo()
  const writer = open(OpenAccess.WRITE)
  expect(await settled(writer)).toBe("pending")
  const reader = await open(OpenAccess.READ, true)
  void close(reader)
  const committed = await writer
  void close(committed)
})

test("after every end closes, the next open gets a fresh pipe", async () => {
  const { page, open } = fifo()
  void close(await open(OpenAccess.READWRITE))
  await eventually(() => page.endedUsers.length === 1)
  void close(await open(OpenAccess.READWRITE))
  expect(page.created).toBe(2)
  await eventually(() => page.endedUsers.length === 2)
})

test("a release the page cannot make ends the mapping once and reports one fault", async () => {
  const { page, table, open } = fifo()
  const both = await open(OpenAccess.READWRITE)
  page.failRelease = true
  void close(both)
  void close(both)
  await eventually(() => page.endedUsers.length === 1 && table.size === 0)
  expect(page.faults).toHaveLength(1)
})

test("ends that close after a failed release report no further fault", async () => {
  const { page, table, open } = fifo()
  const reader = open(OpenAccess.READ)
  const writer = await open(OpenAccess.WRITE)
  const both = await open(OpenAccess.READWRITE)
  const parked = await reader
  page.failRelease = true
  for (const end of [writer, parked, both]) void close(end)
  await eventually(() => page.endedUsers.length === 1 && table.size === 0)
  expect(page.faults).toHaveLength(1)
})

test("an opener that joins while the last end's release finishes meets the next writer", async () => {
  const { page, table, open, holdNextClose } = fifo()
  const both = await open(OpenAccess.READWRITE)
  const unpinned = Promise.withResolvers<void>()
  void both.release(unpinned.promise)
  // The next reader's own inode reference closes only after the release has finished.
  const duplicate = Promise.withResolvers<void>()
  holdNextClose(duplicate.promise)
  const reader = open(OpenAccess.READ)
  unpinned.resolve()
  // Both of O_RDWR's reservations are released, and the release has settled the node.
  await eventually(() => page.released === 2)
  duplicate.resolve()
  const writer = open(OpenAccess.WRITE)
  const [read, write] = await within(Promise.all([reader, writer]), "the reader and writer met")
  expect(table.size).toBe(1)
  void close(read)
  void close(write)
  await eventually(() => table.size === 0 && page.pipes.size === 0)
})

test("a nonblocking writer whose reader leaves while it reserves fails ENXIO and never parks", async () => {
  const { page, table, open } = fifo()
  const reader = await open(OpenAccess.READ, true)
  const reserving = Promise.withResolvers<void>()
  page.writerReserveGate = reserving.promise
  // A reader is there, so the writer passes the first check and waits in its reservation.
  const writer = open(OpenAccess.WRITE, true).catch(errnoOf)
  void close(reader)
  await eventually(() => page.endedUsers.length === 1)
  reserving.resolve()
  expect(await within(writer, "the writer settled")).toBe(Errno.ENXIO)
  await eventually(() => table.size === 0)
})

test("a parked writer loses its grant before rendezvous and cannot release a reader", async () => {
  const { open, table } = fifo()
  const parked = Promise.withResolvers<void>()
  let allowed = true
  const writer = open(OpenAccess.WRITE, false, undefined, () => {
    if (!allowed) throw new VfsErrnoError(Errno.ENOTCAPABLE, "write withdrawn")
    parked.resolve()
  }).catch(errnoOf)
  await within(parked.promise, "writer arrived")
  allowed = false
  const reader = open(OpenAccess.READ)
  expect(await within(writer, "denied writer")).toBe(Errno.ENOTCAPABLE)
  const replacement = await within(open(OpenAccess.WRITE, true), "replacement writer")
  const peer = await within(reader, "reader met replacement")
  void close(replacement)
  void close(peer)
  await eventually(() => table.size === 0)
})

/** A process's only descriptor of a FIFO's read end, whose release the page holds until `release`. */
async function heldReadEnd() {
  const { page, table, inode } = fifo()
  const gate = Promise.withResolvers<void>()
  page.releaseGate = gate.promise
  const ofd = await openFifoDescription({
    table,
    file: inode(),
    options: { access: OpenAccess.READ },
    contextKey: 1,
    nonBlock: true,
    signal: new AbortController().signal,
  })
  const fds = new ProcessFdTable(undefined, { lockOwnerPid: 1 })
  const fd = fds.install(ofd, fifoInstallOptions(ofd, undefined, false))
  const close = () => fds.releasing(false, () => fds.close(fd)).started
  return { page, ofd, fds, close, release: gate.resolve }
}

test("closing a FIFO's last descriptor waits for the end's release", async () => {
  const { page, close, release } = await heldReadEnd()
  const started = close()
  expect(started).toHaveLength(1)
  expect(await settled(Promise.all(started))).toBe("pending")
  expect(page.released).toBe(0)
  release()
  await within(Promise.all(started), "the release")
  expect(page.released).toBe(1)
})

test("closing a FIFO end that a running call uses waits for nothing", async () => {
  const { page, ofd, fds, close, release } = await heldReadEnd()
  ofd.pinIo()
  expect(close()).toEqual([])
  release()
  expect(page.released).toBe(0)
  await ofd.unpinIo()
  await within(fds.reclaimed(), "the release")
  expect(page.released).toBe(1)
})

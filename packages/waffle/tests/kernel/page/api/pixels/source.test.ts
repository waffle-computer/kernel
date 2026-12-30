/** Pixels out of the live files of a system: what is read, what an open reference survives, and that it is given back once. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { BLOCK } from "../../../../../kernel/abi/calls.ts"
import { Open, Whence } from "../../../../../kernel/abi/wire.ts"
import { Making } from "../../../../../kernel/core/making.ts"
import type { PixelFile } from "../../../../../kernel/page/api/pixels/copy.ts"
import {
  openPixelFile,
  type ReadableFile,
  retainPixelFile,
} from "../../../../../kernel/page/api/pixels/source.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { VfsReadRectsClient } from "../../../../../vfs/worker/read-rects-port.ts"
import { Access, F, FileKind, type Task } from "../../../core.ts"
import { Core } from "../../../core/builds.ts"
import { chooseForFile } from "../../../scene.ts"
import { aroundSteps } from "../../after-look.ts"
import { patiently } from "../../beside.ts"
import { PAGE } from "./mapper.ts"
import { SAVED, type SourcePage, sourcePage, TOOL, type Wanted } from "./source-page.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const never = new AbortController().signal
const BOTH = Access.Read | Access.Write

const ends: SourcePage[] = []
afterEach(async () => {
  for (const source of ends.splice(0)) await source.end()
})
async function begin(wanted?: Wanted): Promise<SourcePage> {
  const source = await sourcePage(wanted)
  ends.push(source)
  return source
}

/** No two places near each other have the same byte. */
const pattern = (length: number, from = 0): Uint8Array<ArrayBuffer> =>
  Uint8Array.from({ length }, (_, i) => (from + i * 7 + (i >> 8) * 31) & 0xff)
/** Pixels of three bytes behind one more, so a page of any size ends inside one. The rows have a gap. */
const WIDTH = 50
const PIXEL = 3
const STRIDE = 160
const START = 1
const rowsIn = (length: number): number => Math.floor((length - START) / STRIDE)
const imageOf = (length: number, handle: number) => ({
  handle,
  width: WIDTH,
  height: rowsIn(length),
  offset: BigInt(START),
  stride: STRIDE,
  bytesPerPixel: PIXEL,
  rects: [{ x: 0, y: 0, width: WIDTH, height: rowsIn(length) }],
})
function pixelsIn(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const row = WIDTH * PIXEL
  const out = new Uint8Array(rowsIn(bytes.length) * row)
  for (let y = 0; y < rowsIn(bytes.length); y++) {
    const from = START + y * STRIDE
    out.set(bytes.subarray(from, from + row), y * row)
  }
  return out
}
async function readAll({ pixels }: SourcePage, handle: number, length: number) {
  const buffer = await pixels.readRects(imageOf(length, handle))
  expect(buffer).toBeInstanceOf(ArrayBuffer)
  return new Uint8Array(buffer)
}
const put = ({ beside }: SourcePage, path: string, bytes: Uint8Array): Promise<void> =>
  patiently(() => beside.root.put(path, bytes, 0o666))
const errorOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => "it worked",
    (error: unknown) => error,
  )
/** Copies what each visit lends. */
async function visited(
  file: PixelFile,
  offset: number,
  length: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const parts: Uint8Array<ArrayBuffer>[] = []
  await file.visit(offset, length, never, (bytes) => void parts.push(bytes.slice()))
  expect(parts.length).toBeLessThanOrEqual(1)
  return parts[0] ?? new Uint8Array(0)
}
/** Hears of each step of the page's file calls right after it, before anybody else goes on. `BLOCK` is one that is made again. */
async function afterSteps({ page }: SourcePage, tell: (answer: number) => void): Promise<void> {
  const { files } = await page.started
  aroundSteps(files, (step) => {
    const answer = step()
    tell(answer)
    return answer
  })
}
/** Opens a file whose visits tell where they are once they have looked for their bytes, and wait if they have to. */
const openWatched = ({ page, pixels }: SourcePage, path: string, tell: (offset: number) => void) =>
  pixels.retain(async (signal) => {
    const file = await openPixelFile(page, path, signal)
    return {
      size: (stop) => file.size(stop),
      visit: (...given) => {
        const visit = file.visit(...given)
        tell(given[0])
        return visit
      },
      close: () => file.close(),
    }
  })
/** Settled when a visit has found the mapped part, which begins at `PAGE`. */
function partFound() {
  const { promise, resolve } = Promise.withResolvers<void>()
  const tell = (offset: number): void => {
    if (offset >= PAGE) resolve()
  }
  return { promise, tell }
}
/** What a listener takes out of a transfer: another process has the same open file, with the same position. */
function received({ beside }: SourcePage, sender: Task, fd: number) {
  const { by } = beside.world
  const { slot } = beside.fork(sender)
  const receiver = beside.programIn(slot)
  let closes = 0
  const file: ReadableFile = {
    slot,
    fd,
    close: async () => {
      closes++
      expect(receiver.close(fd)).toBe(0)
    },
  }
  return {
    file,
    closes: () => closes,
    isOpen: () => typeof by.fstat(receiver.task, fd) === "object",
  }
}
function openFor({ beside, mapper }: SourcePage, path: string, access = BOTH, how = 0): number {
  const fd = beside.programIn(mapper.task.slot).open(path, { access, how })
  expect(fd).toBeGreaterThanOrEqual(0)
  return fd
}

inRust(
  "a temporary file gives its live bytes, and nothing of it stays in what was read",
  async () => {
    const source = await begin()
    const bytes = pattern(13_000)
    await put(source, "/tmp/image", bytes)
    const before = source.handles
    const handle = await source.pixels.openReadFileHandle("/tmp/image")
    expect(source.handles).toBe(before + 1)
    const first = await readAll(source, handle, bytes.length)
    expect(first).toEqual(pixelsIn(bytes))
    const next = pattern(bytes.length, 99)
    await put(source, "/tmp/image", next)
    expect(first).toEqual(pixelsIn(bytes))
    expect(await readAll(source, handle, bytes.length)).toEqual(pixelsIn(next))
    await source.pixels.closeReadFileHandle(handle)
    expect(source.handles).toBe(before)
  },
)

inRust("a saved file comes from the disk, also after its name is gone", async () => {
  const source = await begin({ hasDisk: true })
  const bytes = pattern(30_000)
  await put(source, `${SAVED}/image`, bytes)
  source.forget()
  const before = source.handles
  const handle = await source.pixels.openReadFileHandle(`${SAVED}/image`)
  expect(await readAll(source, handle, bytes.length)).toEqual(pixelsIn(bytes))
  expect(await patiently(() => source.beside.root.unlink(`${SAVED}/image`))).toBe(0)
  source.forget()
  expect(await readAll(source, handle, bytes.length)).toEqual(pixelsIn(bytes))
  await source.pixels.closeReadFileHandle(handle)
  expect(source.handles).toBe(before)
})

inRust("a mapped part gives what programs have published, between ordinary pages", async () => {
  const source = await begin()
  const bytes = pattern(PAGE * 3)
  await put(source, "/tmp/image", bytes)
  const fd = openFor(source, "/tmp/image")
  const { home } = await source.mapper.map(fd, PAGE)
  expect(home.slice()).toEqual(bytes.slice(PAGE, PAGE * 2))
  // The store still has the older bytes.
  home.set(pattern(PAGE, 50))
  bytes.set(pattern(PAGE, 50), PAGE)
  const handle = await source.pixels.openReadFileHandle("/tmp/image")
  expect(source.beside.root.unlink("/tmp/image")).toBe(0)
  expect(source.beside.programIn(source.mapper.task.slot).close(fd)).toBe(0)
  expect(await readAll(source, handle, bytes.length)).toEqual(pixelsIn(bytes))
  home[START] = 1
  bytes[PAGE + START] = 1
  expect(await readAll(source, handle, bytes.length)).toEqual(pixelsIn(bytes))
  const { handles } = source
  await source.pixels.closeReadFileHandle(handle)
  expect(source.handles).toBe(handles - 1)
  expect(source.mapper.errors).toEqual([])
})

inRust("each visit ends with its page or part and lends the bytes only once", async () => {
  const source = await begin()
  const bytes = pattern(PAGE * 2 + 10)
  await put(source, "/tmp/image", bytes)
  await source.mapper.map(openFor(source, "/tmp/image"), PAGE)
  const file = await openPixelFile(source.page, "/tmp/image", never)
  try {
    expect(await file.size(never)).toBe(bytes.length)
    expect(await visited(file, 4094, 100)).toEqual(bytes.slice(4094, 4096))
    expect(await visited(file, PAGE - 1, 100)).toEqual(bytes.slice(PAGE - 1, PAGE))
    expect(await visited(file, PAGE * 2 - 3, 100)).toEqual(bytes.slice(PAGE * 2 - 3, PAGE * 2))
    expect(await visited(file, PAGE + 1, PAGE)).toEqual(bytes.slice(PAGE + 1, PAGE * 2))
    expect(await visited(file, PAGE * 2 + 8, 100)).toEqual(bytes.slice(PAGE * 2 + 8))
    expect(await visited(file, bytes.length, 100)).toEqual(new Uint8Array(0))
    for (const offset of [-1, 0.5, 2 ** 53])
      await expect(file.visit(offset, 1, never, () => {})).rejects.toMatchObject({
        errno: Errno.EINVAL,
      })
    // An error of the copy is the one of the visit, and the part is free after it.
    const wrong = new Error("wrong")
    const copy = (): never => {
      throw wrong
    }
    await expect(file.visit(PAGE, 1, never, copy)).rejects.toMatchObject({ cause: wrong })
    expect(await visited(file, PAGE, 1)).toEqual(bytes.slice(PAGE, PAGE + 1))
  } finally {
    await file.close()
  }
})

inRust(
  "a transfer keeps its file without the name and the sender, and never moves the sender",
  async () => {
    const source = await begin()
    const { beside, mapper, pixels } = source
    const bytes = pattern(9000)
    await put(source, "/tmp/sent", bytes)
    const fd = openFor(source, "/tmp/sent", Access.Read)
    const sender = beside.programIn(mapper.task.slot)
    expect(beside.world.by.seek(mapper.task, fd, 100, Whence.SET)).toBe(100)
    const { file, closes, isOpen } = received(source, mapper.task, fd)
    const handle = await pixels.retain((signal) => retainPixelFile(source.page, file, signal))
    expect(await readAll(source, handle, bytes.length)).toEqual(pixelsIn(bytes))
    const next = new Uint8Array(20)
    expect(sender.readFrom(fd, next)).toBe(next.length)
    expect(next).toEqual(bytes.slice(100, 120))
    expect(beside.root.rename("/tmp/sent", "/tmp/other")).toBe(0)
    expect(beside.root.unlink("/tmp/other")).toBe(0)
    expect(sender.close(fd)).toBe(0)
    expect(await readAll(source, handle, bytes.length)).toEqual(pixelsIn(bytes))
    expect(isOpen()).toBe(true)
    await pixels.closeReadFileHandle(handle)
    await pixels.closeReadFileHandle(handle)
    expect(closes()).toBe(1)
    expect(isOpen()).toBe(false)
  },
)

inRust("an installed file that a program sends is read before its sender reads it", async () => {
  const tool = pattern(9000)
  const source = await begin({ tool })
  const { beside, mapper, page, pixels } = source
  const { kernel, by } = beside.world
  const fd = openFor(source, TOOL, Access.Read)
  const sender = beside.programIn(mapper.task.slot)
  expect(by.seek(mapper.task, fd, 100, Whence.SET)).toBe(100)
  const { file, closes, isOpen } = received(source, mapper.task, fd)
  const kind = () => kernel.fileWord(kernel.file(file.slot, fd), F.Kind)
  expect(kind()).toBe(FileKind.Image)
  let size = 0
  const handle = await pixels.retain(async (signal) => {
    const opened = await retainPixelFile(page, file, signal)
    size = await opened.size(signal)
    return opened
  })
  expect(size).toBe(tool.length)
  expect(await readAll(source, handle, tool.length)).toEqual(pixelsIn(tool))
  // Nothing but the sender's own read makes it an ordinary open file, and that begins where the sender was.
  expect(kind()).toBe(FileKind.Image)
  const next = new Uint8Array(20)
  expect(sender.readFrom(fd, next)).toBe(next.length)
  expect(next).toEqual(tool.slice(100, 120))
  expect(kind()).toBe(FileKind.Regular)
  expect(sender.close(fd)).toBe(0)
  expect(await readAll(source, handle, tool.length)).toEqual(pixelsIn(tool))
  await pixels.closeReadFileHandle(handle)
  expect([closes(), isOpen()]).toEqual([1, false])
})

inRust("a file that is cut during a read is too short for it", async () => {
  const source = await begin()
  const { beside, mapper, pixels, page } = source
  const bytes = pattern(20_000)
  await put(source, "/tmp/image", bytes)
  const fd = openFor(source, "/tmp/image")
  const before = source.handles
  let visits = 0
  const handle = await pixels.retain(async (signal) => {
    const file = await openPixelFile(page, "/tmp/image", signal)
    return {
      size: (stop) => file.size(stop),
      visit: async (...given) => {
        await file.visit(...given)
        if (++visits === 1) expect(beside.world.by.truncate(mapper.task, fd, 5000)).toBe(0)
      },
      close: () => file.close(),
    }
  })
  expect(await errorOf(readAll(source, handle, bytes.length))).toMatchObject({
    errno: Errno.EINVAL,
  })
  expect(visits).toBeGreaterThan(1)
  expect(await readAll(source, handle, 5000)).toEqual(pixelsIn(bytes.subarray(0, 5000)))
  await pixels.closeReadFileHandle(handle)
  expect(source.handles).toBe(before)
})

inRust("what is cut while the disk brings it is not lent any more", async () => {
  const source = await begin({ hasDisk: true })
  const { beside, mapper, page } = source
  await put(source, `${SAVED}/image`, pattern(20_000))
  const fd = await patiently(() => openFor(source, `${SAVED}/image`))
  const file = await openPixelFile(page, `${SAVED}/image`, never)
  try {
    source.forget()
    let cuts = 0
    // The disk answers in this thread, so it can't before this is over.
    await afterSteps(source, (answer) => {
      if (answer !== BLOCK || cuts > 0) return
      cuts++
      expect(beside.world.by.truncate(mapper.task, fd, 0)).toBe(0)
    })
    expect(await visited(file, 9000, 100)).toEqual(new Uint8Array(0))
    expect(cuts).toBe(1)
    expect(await file.size(never)).toBe(0)
  } finally {
    await file.close()
  }
})

inRust("a Worker that dies with a part in its hands lets the page go on", async () => {
  const source = await begin()
  const bytes = pattern(PAGE * 2)
  await put(source, "/tmp/image", bytes)
  const mapped = await source.mapper.map(openFor(source, "/tmp/image"), PAGE)
  const found = partFound()
  const handle = await openWatched(source, "/tmp/image", found.tell)
  mapped.take()
  const reading = readAll(source, handle, bytes.length)
  await found.promise
  // It has begun before that, and reads it all the same, because it has to wait for the part.
  mapped.home[START] = 77
  bytes[PAGE + START] = 77
  await source.loseWorker()
  expect(await reading).toEqual(pixelsIn(bytes))
  const { handles } = source
  await source.pixels.closeReadFileHandle(handle)
  expect(source.handles).toBe(handles - 1)
})

inRust(
  "a disk that is lost during a read is an I/O error, and the file is still given back",
  async () => {
    const source = await begin({ hasDisk: true })
    const bytes = pattern(20_000)
    await put(source, `${SAVED}/image`, bytes)
    const before = source.handles
    const begun = Promise.withResolvers<void>()
    const handle = await openWatched(source, `${SAVED}/image`, () => begun.resolve())
    source.forget()
    source.stopDisk()
    const reading = errorOf(readAll(source, handle, bytes.length))
    await begun.promise
    await source.loseDisk()
    expect(await reading).toMatchObject({ errno: Errno.EIO })
    await source.pixels.closeReadFileHandle(handle)
    expect(source.handles).toBe(before)
  },
)

inRust("a port that closes stops its read while a program still has the part", async () => {
  const source = await begin()
  const { mapper, pixels } = source
  const bytes = pattern(PAGE * 2)
  await put(source, "/tmp/image", bytes)
  const mapped = await mapper.map(openFor(source, "/tmp/image"), PAGE)
  const before = source.handles
  let isTaken = false
  const found = partFound()
  const handle = await openWatched(source, "/tmp/image", (offset) => {
    if (isTaken) found.tell(offset)
  })
  // Now the page has the memory of the part, so the next visit there waits for nothing but the program.
  expect(await readAll(source, handle, bytes.length)).toEqual(pixelsIn(bytes))
  const port = await pixels.createReadRectsPort()
  const client = new VfsReadRectsClient(structuredClone(port, { transfer: [port] }))
  mapped.take()
  isTaken = true
  const reading = errorOf(client.readRects(imageOf(bytes.length, handle)))
  await found.promise
  client.close()
  // It waits for the read, which nothing but the port has ended.
  await pixels.closeReadFileHandle(handle)
  expect(source.handles).toBe(before)
  expect(await reading).toBeInstanceOf(Error)
  mapped.release()
  const again = await pixels.openReadFileHandle("/tmp/image")
  expect(await readAll(source, again, bytes.length)).toEqual(pixelsIn(bytes))
  await pixels.closeReadFileHandle(again)
})

inRust("cancellation keeps its reason and leaves nothing open", async () => {
  const source = await begin()
  const { beside, mapper, page } = source
  await put(source, "/tmp/image", pattern(100))
  const fd = openFor(source, "/tmp/image", Access.Read)
  const before = source.handles
  const reason = new Error("nobody wants it")
  const ended = AbortSignal.abort(reason)
  expect(await errorOf(openPixelFile(page, "/tmp/image", ended))).toBe(reason)
  const { file, closes, isOpen } = received(source, mapper.task, fd)
  expect(await errorOf(retainPixelFile(page, file, ended))).toBe(reason)
  expect([closes(), isOpen()]).toEqual([1, false])
  const open = await openPixelFile(page, "/tmp/image", never)
  expect(await errorOf(open.size(ended))).toBe(reason)
  await Promise.all([open.close(), open.close()])
  // Another file has its descriptor now.
  const other = await openPixelFile(page, "/tmp/image", never)
  expect(await errorOf(open.size(never))).toMatchObject({ errno: Errno.EBADF })
  await open.close()
  expect(await other.size(never)).toBe(100)
  await other.close()
  expect(source.handles).toBe(before)
  expect(beside.programIn(mapper.task.slot).close(fd)).toBe(0)
})

inRust("a pipe in the place of a file is refused, and nobody waits for its writer", async () => {
  const source = await begin()
  const { root } = source.beside
  const { page } = source
  await put(source, "/tmp/image", pattern(100))
  await put(source, "/tmp/other", pattern(200))
  root.symlink("/tmp/image", "/tmp/link")
  for (const pipe of ["/tmp/pipe", "/tmp/second"]) expect(root.mkfifo(pipe, 0o666)).toBe(0)
  root.symlink("/tmp/second", "/tmp/leads")
  const before = source.handles
  let swap: (() => number) | undefined
  await afterSteps(source, (answer) => {
    if (answer === BLOCK || !swap) return
    expect(swap()).toBe(0)
    swap = undefined
  })
  const swaps = {
    "/tmp/link": () => root.rename("/tmp/leads", "/tmp/link"),
    "/tmp/image": () => root.rename("/tmp/pipe", "/tmp/image"),
  }
  for (const [path, act] of Object.entries(swaps)) {
    // The first step finds the file, and the pipe is there before the second one opens it.
    swap = act
    const error = await errorOf(openPixelFile(page, path, never))
    expect(error, path).toMatchObject({ errno: Errno.EINVAL })
    expect(swap).toBeUndefined()
    expect(source.handles).toBe(before)
    const other = await openPixelFile(page, "/tmp/other", never)
    expect(await visited(other, 0, 200)).toEqual(pattern(200))
    await other.close()
  }
  expect(source.handles).toBe(before)
})

inRust("a pipe that is there before is not even opened", async () => {
  const source = await begin()
  expect(source.beside.root.mkfifo("/tmp/pipe", 0o666)).toBe(0)
  const before = source.handles
  const seen: number[] = []
  await afterSteps(source, () => void seen.push(source.handles))
  const error = await errorOf(openPixelFile(source.page, "/tmp/pipe", never))
  expect(error).toMatchObject({ errno: Errno.EINVAL })
  expect(seen.length).toBeGreaterThan(0)
  expect(seen.filter((handles) => handles !== before)).toEqual([])
})

inRust("only regular files with read rights have pixels", async () => {
  const source = await begin()
  const { beside, mapper, page } = source
  await put(source, "/tmp/image", pattern(100))
  beside.root.symlink("/tmp/image", "/tmp/link")
  expect(beside.root.mkfifo("/tmp/pipe", 0o666)).toBe(0)
  const before = source.handles
  const refused = {
    "/tmp": Errno.EISDIR,
    "/tmp/pipe": Errno.EINVAL,
    "/dev/null": Errno.EINVAL,
    "/proc/uptime": Errno.EINVAL,
    "/tmp/missing": Errno.ENOENT,
  }
  for (const [path, errno] of Object.entries(refused)) {
    const error = await errorOf(openPixelFile(page, path, never))
    expect(error, path).toMatchObject({ errno })
  }
  const linked = await openPixelFile(page, "/tmp/link", never)
  expect(await visited(linked, 0, 100)).toEqual(pattern(100))
  await linked.close()
  expect(source.handles).toBe(before)

  const { by } = beside.world
  const [readEnd] = by.pipe(mapper.task)
  const directory = by.open(mapper.task, -2, "/tmp", true, Open.DIRECTORY, Access.Read, 0, 0)
  const wrong = [
    [openFor(source, "/tmp/image", Access.Write), Errno.EBADF],
    [readEnd, Errno.EINVAL],
    [directory, Errno.EISDIR],
  ] as const
  for (const [fd, errno] of wrong) {
    const { file, closes, isOpen } = received(source, mapper.task, fd)
    expect(await errorOf(retainPixelFile(page, file, never))).toMatchObject({ errno })
    expect([closes(), isOpen()]).toEqual([1, false])
  }
})

inRust(
  "an installed program and a file that comes later are brought before the first read",
  async () => {
    const tool = pattern(9000)
    const source = await begin({ tool })
    const { beside, page } = source
    const opened = await openPixelFile(page, TOOL, never)
    expect(await visited(opened, 8000, 5000)).toEqual(tool.slice(8000, 8192))
    await opened.close()

    const bytes = pattern(6000, 5)
    const identity = new Int32Array(8).fill(1234)
    let asked = 0
    page.supplies.add(identity, async () => {
      asked++
      return bytes
    })
    beside.root.make({
      kind: Making.LATER,
      path: "/tmp/late",
      mode: 0o644,
      size: bytes.length,
      source: identity,
    })
    const late = await openPixelFile(page, "/tmp/late", never)
    expect(await visited(late, 4096, 5000)).toEqual(bytes.slice(4096))
    expect(asked).toBe(1)
    await late.close()
  },
)

/** The page's calls for pixels and its listeners share one reader, whoever needs it first. The files here are played. */
import { afterAll, afterEach, expect, mock, test } from "bun:test"
import { joined } from "../../../../../kernel/page/api/joined.ts"
import type { Page } from "../../../../../kernel/page/api/page.ts"
import { PixelReads } from "../../../../../kernel/page/api/pixels/handles.ts"
import { PixelRegistry, pixelsFor } from "../../../../../kernel/page/api/pixels/registry.ts"
import { pixelsOf } from "../../../../../kernel/page/api/windows.ts"
import { untilObserved } from "../../../../../testing/page-wait.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { VfsReadRectsClient } from "../../../../../vfs/worker/read-rects-port.ts"
import { chooseForFile } from "../../../scene.ts"
import { failureOf } from "../catalog/world.ts"
import { atOnce, begin, endPages, failOnce, NOT_LOADED } from "../later-page.ts"
import { FileParts, image, pattern, wanted } from "../pixels/files.ts"

await chooseForFile(afterAll)
afterEach(endPages)

const HANG_MS = 10_000
/** Each look at the page's reason makes a new error. */
const OVER = { message: "Runtime is disposed" }
type Code = { readonly openPixels: (page: Page) => PixelReads }

/** A page whose reader opens `file` for each path. */
function pageWith(file = new FileParts(pattern())) {
  const { page, end } = begin(atOnce)
  const code: Code = { openPixels: ({ ending }) => new PixelReads(ending, async () => file) }
  const download = mock(async () => code)
  const pixels = new PixelRegistry(page, download)
  // As `start.ts` joins it to the other calls about files.
  const filesystem = joined({}, pixelsOf(page, pixels))
  return { page, end, file, code, download, pixels, filesystem }
}
const bytesOf = (buffer: ArrayBuffer): Uint8Array => new Uint8Array(buffer)
/** The next visits of `file` wait until `open`, or until their read is canceled. */
function gateOf(file: FileParts) {
  const entered = Promise.withResolvers<AbortSignal>()
  const gate = Promise.withResolvers<void>()
  file.beforeVisit = (signal) => {
    signal.addEventListener("abort", () => gate.resolve(), { once: true })
    entered.resolve(signal)
    return gate.promise
  }
  return { entered: entered.promise, open: gate.resolve }
}

// Who comes first

test("a page has one registry, and another page has its own", async () => {
  const { page } = begin(atOnce)
  const first = pixelsFor(page)
  expect(pixelsFor(page)).toBe(first)
  expect(first.loaded).toBeUndefined()
  const other = begin(atOnce)
  expect(pixelsFor(other.page)).not.toBe(first)
})
test("a listener that keeps a file first shares its numbers with the page's calls", async () => {
  const { pixels, filesystem, download, file } = pageWith()
  const sent = new FileParts(pattern().fill(9))
  const kept = await (await pixels.load()).retain(async () => sent)
  const opened = await filesystem.openReadFileHandle("/image")
  expect(opened).not.toBe(kept)
  expect(bytesOf(await filesystem.readRects({ ...image, handle: kept }))).toEqual(
    wanted.slice().fill(9),
  )
  expect(bytesOf(await filesystem.readRects({ ...image, handle: opened }))).toEqual(wanted)
  await pixels.loaded?.closeReadFileHandle(kept)
  expect([sent.closes, file.closes]).toEqual([1, 0])
  expect(download).toHaveBeenCalledTimes(1)
})
test("first calls at the same time get one reader and different numbers", async () => {
  const { pixels, filesystem, download, code } = pageWith()
  const { promise, resolve } = Promise.withResolvers<Code>()
  download.mockImplementation(() => promise)
  const opening = filesystem.openReadFileHandle("/image")
  const keeping = pixels.load().then((reads) => reads.retain(async () => new FileParts(pattern())))
  const connecting = filesystem.createReadRectsPort()
  const again = filesystem.openReadFileHandle("/image")
  resolve(code)
  const handles = await Promise.all([opening, keeping, again])
  expect(new Set(handles).size).toBe(handles.length)
  const client = new VfsReadRectsClient(await connecting)
  try {
    for (const handle of handles)
      expect(bytesOf(await client.readRects({ ...image, handle }))).toEqual(wanted)
  } finally {
    client.close()
  }
  expect(download).toHaveBeenCalledTimes(1)
})
test("a reader that could not be loaded is asked for again", async () => {
  const { filesystem, download } = pageWith()
  failOnce(download)
  expect(await failureOf(filesystem.openReadFileHandle("/image"))).toMatchObject(NOT_LOADED)
  const handle = await filesystem.openReadFileHandle("/image")
  expect(bytesOf(await filesystem.readRects({ ...image, handle }))).toEqual(wanted)
})

// The calls themselves

test("closing loads nothing, may be repeated, and is as quiet after the page's end", async () => {
  const { filesystem, download, file, end } = pageWith()
  await filesystem.closeReadFileHandle(1)
  expect(download).toHaveBeenCalledTimes(0)
  const handle = await filesystem.openReadFileHandle("/image")
  await filesystem.closeReadFileHandle(handle)
  await filesystem.closeReadFileHandle(handle)
  expect(file.closes).toBe(1)
  const left = await filesystem.openReadFileHandle("/image")
  await end()
  await filesystem.closeReadFileHandle(left)
  expect(file.closes).toBe(2)
})
test("a read without any open file is EBADF, or EINVAL for a wrong image", async () => {
  const { filesystem } = pageWith()
  const request = { ...image, handle: 1 }
  await expect(filesystem.readRects(request)).rejects.toMatchObject({ errno: Errno.EBADF })
  const wrong = filesystem.readRects({ ...request, stride: 1 })
  await expect(wrong).rejects.toMatchObject({ errno: Errno.EINVAL })
})
test("a first read keeps the request of its call, although the reader has to load", async () => {
  for (const [x, later, errno] of [
    [0, 300, Errno.EBADF],
    [300, 0, Errno.EINVAL],
  ] as const) {
    const { page, filesystem } = pageWith()
    await page.started
    const rect = { x, y: 0, width: 1, height: 1 }
    const reading = failureOf(filesystem.readRects({ ...image, handle: 1, rects: [rect] }))
    rect.x = later
    expect(await reading).toMatchObject({ errno })
  }
  const { page, filesystem } = pageWith()
  await page.started
  const request = { ...image, handle: 1 }
  const reading = failureOf(filesystem.readRects(request))
  request.stride = 1
  expect(await reading).toMatchObject({ errno: Errno.EBADF })
})
test("a wrong first request loads nothing, and each request is looked at once", async () => {
  const { filesystem, download } = pageWith()
  const wrong = await failureOf(filesystem.readRects({ ...image, handle: 1, stride: 1 }))
  expect(wrong).toMatchObject({ errno: Errno.EINVAL })
  expect(download).toHaveBeenCalledTimes(0)
  let looks = 0
  const request = {
    ...image,
    get handle() {
      looks++
      return 1
    },
  }
  expect(await failureOf(filesystem.readRects(request))).toMatchObject({ errno: Errno.EBADF })
  expect(looks).toBe(1)
  expect(await filesystem.openReadFileHandle("/image")).toBe(1)
  expect(bytesOf(await filesystem.readRects(request))).toEqual(wanted)
  expect(looks).toBe(2)
})
test("the caller may change a request right after the call", async () => {
  const { filesystem } = pageWith()
  const handle = await filesystem.openReadFileHandle("/image")
  const request = { ...image, handle, rects: image.rects.slice() }
  const reading = filesystem.readRects(request)
  request.rects.length = 0
  request.stride = 1
  expect(bytesOf(await reading)).toEqual(wanted)
})

// The end

test("after the page's end nothing is loaded any more", async () => {
  const { pixels, filesystem, download, end } = pageWith()
  await end()
  const late = [
    filesystem.openReadFileHandle("/image"),
    filesystem.readRects({ ...image, handle: 1 }),
    filesystem.readRects({ ...image, handle: 1, stride: 1 }),
    filesystem.createReadRectsPort(),
    pixels.load(),
  ]
  for (const call of late) expect(await failureOf(call)).toMatchObject(OVER)
  expect(download).toHaveBeenCalledTimes(0)
})
test("an end while the reader loads ends the waiting calls and makes no reader", async () => {
  const { pixels, filesystem, download, code, end } = pageWith()
  const { promise, resolve } = Promise.withResolvers<Code>()
  download.mockImplementation(() => promise)
  const opening = failureOf(filesystem.openReadFileHandle("/image"))
  const keeping = failureOf(pixels.load())
  await untilObserved(async () => download.mock.calls.length > 0, "the download", HANG_MS)
  await end()
  expect(await opening).toMatchObject(OVER)
  expect(await keeping).toMatchObject(OVER)
  resolve(code)
  await Bun.sleep(0)
  expect(pixels.loaded).toBeUndefined()
})
test("the end closes files of the page and of listeners once, and one that arrives late", async () => {
  const { pixels, filesystem, file, end } = pageWith()
  await filesystem.openReadFileHandle("/image")
  const reads = await pixels.load()
  const [sent, late] = [new FileParts(pattern()), new FileParts(pattern())]
  const kept = await reads.retain(async () => sent)
  const arriving = Promise.withResolvers<FileParts>()
  const keeping = reads.retain(() => arriving.promise)
  const ended = end()
  arriving.resolve(late)
  await expect(keeping).rejects.toMatchObject({ errno: Errno.ECANCELED })
  await ended
  // The listener doesn't know that the page was faster.
  await pixels.loaded?.closeReadFileHandle(kept)
  expect([file.closes, sent.closes, late.closes]).toEqual([1, 1, 1])
  expect(await failureOf(pixels.load())).toMatchObject(OVER)
})
test("the end cancels a direct read and lets go of its file afterwards", async () => {
  const { filesystem, file, end } = pageWith()
  const { entered } = gateOf(file)
  const handle = await filesystem.openReadFileHandle("/image")
  const reading = failureOf(filesystem.readRects({ ...image, handle }))
  await entered
  await end()
  expect(await reading).toMatchObject(OVER)
  expect(file.closes).toBe(1)
})

// Ports

test("a lost port cancels its read, and the number still works for others", async () => {
  const { filesystem, file } = pageWith()
  const { entered } = gateOf(file)
  const handle = await filesystem.openReadFileHandle("/image")
  const [lost, other] = await Promise.all([
    filesystem.createReadRectsPort(),
    filesystem.createReadRectsPort(),
  ])
  const client = new VfsReadRectsClient(lost)
  const reading = failureOf(client.readRects({ ...image, handle }))
  const signal = await entered
  client.close()
  expect(await reading).toMatchObject({ errno: Errno.EBADF })
  await untilObserved(async () => signal.aborted, "the end of the read", HANG_MS)
  expect(file.closes).toBe(0)
  file.beforeVisit = undefined
  expect(bytesOf(await filesystem.readRects({ ...image, handle }))).toEqual(wanted)
  const second = new VfsReadRectsClient(other)
  try {
    expect(bytesOf(await second.readRects({ ...image, handle }))).toEqual(wanted)
  } finally {
    second.close()
  }
})
test("a number that is closed during a read through a port keeps its file until then", async () => {
  const { filesystem, file } = pageWith()
  const { entered, open } = gateOf(file)
  const handle = await filesystem.openReadFileHandle("/image")
  const client = new VfsReadRectsClient(await filesystem.createReadRectsPort())
  try {
    const reading = client.readRects({ ...image, handle })
    await entered
    const closing = filesystem.closeReadFileHandle(handle)
    const refused = await failureOf(client.readRects({ ...image, handle }))
    expect(refused).toMatchObject({ errno: Errno.EBADF })
    expect(file.closes).toBe(0)
    open()
    expect(bytesOf(await reading)).toEqual(wanted)
    await closing
    expect(file.closes).toBe(1)
  } finally {
    client.close()
  }
})
test("the page's end tells a waiting port", async () => {
  const { filesystem, file, end } = pageWith()
  const { entered } = gateOf(file)
  const handle = await filesystem.openReadFileHandle("/image")
  const client = new VfsReadRectsClient(await filesystem.createReadRectsPort())
  const reading = failureOf(client.readRects({ ...image, handle }))
  await entered
  await end()
  expect(await reading).toMatchObject({ errno: Errno.EBADF })
  expect(file.closes).toBe(1)
})

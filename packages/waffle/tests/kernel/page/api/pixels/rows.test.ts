import { expect, test } from "bun:test"
import { Errno } from "../../../../../vfs/errno.ts"
import { FileParts, image, pageWith, pattern, wanted } from "./files.ts"

test("splits inside pixels, rows and padding preserve the packed rectangles", async () => {
  for (let size = 1; size <= pattern().length; size++) {
    const file = new FileParts(pattern(), size)
    const { pixels, end } = pageWith(file)
    const handle = await pixels.openReadFileHandle("/image")
    const rects = image.rects.concat([
      { x: 3, y: 3, width: 0, height: 0 },
      { x: 0, y: 1, width: 2, height: 1 },
      { x: 1, y: 0, width: 1, height: 1 },
    ])
    const data = await pixels.readRects({ ...image, handle, rects })
    await end()
    const expected = Array.from(wanted).concat([9, 10, 11, 12, 3, 4])
    expect(new Uint8Array(data)).toEqual(Uint8Array.from(expected))
  }
})

test("a single mapped range supplies all damaged rows and the result owns its bytes", async () => {
  const file = new FileParts(pattern())
  const { pixels, end } = pageWith(file)
  const handle = await pixels.openReadFileHandle("/image")
  const data = await pixels.readRects({ ...image, handle })
  file.bytes.fill(0)
  expect(new Uint8Array(data)).toEqual(wanted)
  expect(file.visits).toBe(1)
  const empty = await pixels.readRects({ ...image, handle, rects: [] })
  expect(empty.byteLength).toBe(0)
  expect(file.visits).toBe(1)
  await end()
})

test("opaque cell sizes need no channel conversion or alignment", async () => {
  const file = new FileParts(pattern())
  const { pixels, end } = pageWith(file)
  const handle = await pixels.openReadFileHandle("/image")
  for (const bytesPerPixel of [1, 2, 3, 4, 8]) {
    const rects = [{ x: 0, y: 0, width: 1, height: 2 }]
    const cell = { width: 1, height: 2, offset: 1, stride: bytesPerPixel, bytesPerPixel }
    const request = { ...cell, handle, rects }
    const data = await pixels.readRects(request)
    expect(new Uint8Array(data)).toEqual(file.bytes.slice(1, 1 + 2 * bytesPerPixel))
  }
  await end()
})

test("a wait preserves the layout while later visits see new pixels", async () => {
  const file = new FileParts(pattern(), 8)
  file.afterVisit = () => file.bytes.fill(99)
  const { pixels, end } = pageWith(file)
  const handle = await pixels.openReadFileHandle("/image")
  const rect = { x: 1, y: 0, width: 2, height: 3 }
  const request = { ...image, handle, rects: [rect] }
  const reading = pixels.readRects(request)
  rect.x = 0
  request.rects.length = 0
  request.stride = 1
  const data = await reading
  expect(new Uint8Array(data)).toEqual(Uint8Array.of(3, 4, 5, 6, 99, 99, 99, 99, 99, 99, 99, 99))
  await end()
})

test("a file cut short during the copy loses the whole answer, even outside damage", async () => {
  const file = new FileParts(pattern(), 8)
  const { pixels, end } = pageWith(file)
  const handle = await pixels.openReadFileHandle("/image")
  file.afterVisit = () => {
    file.bytes = file.bytes.subarray(0, 12)
  }
  const request = { ...image, handle }
  const short = { errno: Errno.EINVAL }
  await expect(pixels.readRects(request)).rejects.toMatchObject(short)
  expect(file.visits).toBeGreaterThan(1)
  file.bytes = pattern()
  const rects = [{ x: 0, y: 0, width: 1, height: 1 }]
  await expect(pixels.readRects({ ...request, rects })).rejects.toMatchObject(short)
  await expect(pixels.readRects({ ...request, rects: [] })).rejects.toMatchObject(short)
  file.bytes = pattern()
  file.afterVisit = () => {}
  expect(new Uint8Array(await pixels.readRects(request))).toEqual(wanted)
  await end()
})

test("the tail of a row can come from ordinary pages after the last mapping", async () => {
  const memory = new Uint8Array(new SharedArrayBuffer(5))
  memory.set(pattern().subarray(0, memory.length))
  const disk = new FileParts(pattern())
  disk.bytes.fill(0, 0, memory.length)
  const { pixels, end } = pageWith({
    size: () => disk.size(),
    async visit(offset, length, signal, copy) {
      if (offset >= memory.length) return disk.visit(offset, length, signal, copy)
      copy(memory.subarray(offset, offset + length))
    },
    close: () => disk.close(),
  })
  const handle = await pixels.openReadFileHandle("/part")
  const data = await pixels.readRects({ ...image, handle })
  await end()
  expect(new Uint8Array(data)).toEqual(wanted)
  expect(disk.visits).toBe(1)
})

test("a full image takes bounded visits with no read per row", async () => {
  const width = 1024
  const height = 1024
  const bytes = Uint8Array.from({ length: width * height }, (_, i) => i % 251)
  const file = new FileParts(bytes)
  const { pixels, end } = pageWith(file)
  const handle = await pixels.openReadFileHandle("/full")
  const rects = [{ x: 0, y: 0, width, height }]
  const request = { handle, offset: 0, width, height, bytesPerPixel: 1, stride: width, rects }
  const data = await pixels.readRects(request)
  await end()
  expect(new Uint8Array(data)).toEqual(bytes)
  expect(file.visits).toBe(4)
})

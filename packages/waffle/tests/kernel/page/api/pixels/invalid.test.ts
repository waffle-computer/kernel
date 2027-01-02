import { expect, test } from "bun:test"
import { Errno } from "../../../../../vfs/errno.ts"
import { FileParts, image, pageWith, pattern, wanted } from "./files.ts"

test("rejects invalid cells, extents, strides and rectangles before reading", async () => {
  const file = new FileParts(pattern())
  const { pixels, end } = pageWith(file)
  const handle = await pixels.openReadFileHandle("/image")
  const request = { ...image, handle }
  const rect = { x: 0, y: 0, width: 1, height: 1 }
  const bad = [
    { offset: -1n },
    { offset: 1n << 120n },
    { offset: 1.5 },
    { offset: Number.MAX_SAFE_INTEGER + 1 },
    { height: -1 },
    { width: 0 },
    { width: 1e80 },
    { width: 0x4000_0001, stride: 4, bytesPerPixel: 4 },
    { stride: 5 },
    { stride: 0x8000_0000 },
    { bytesPerPixel: 0 },
    { bytesPerPixel: -1 },
    { bytesPerPixel: NaN },
    { bytesPerPixel: 2.5 },
    { rects: [{ ...rect, x: -1 }] },
    { rects: [{ ...rect, y: Infinity }] },
    { rects: [{ ...rect, width: -1 }] },
    { rects: [{ ...rect, height: 0.5 }] },
    { rects: [{ ...rect, x: 2, width: 2 }] },
    { rects: [{ ...rect, y: 2, height: 2 }] },
    { rects: Array.from({ length: 1025 }, () => rect) },
  ]
  const invalid = { errno: Errno.EINVAL }
  for (const fields of bad)
    await expect(pixels.readRects({ ...request, ...fields })).rejects.toMatchObject(invalid)
  expect(file.sizeCalls).toBe(0)
  expect(file.visits).toBe(0)
  await end()
})

test("overflowing image ends are refused before asking the file for its size", async () => {
  const file = new FileParts(pattern())
  const base = Number.MAX_SAFE_INTEGER - file.bytes.length
  const { pixels, end } = pageWith({
    size: async () => base + (await file.size()),
    visit: (offset, length, signal, copy) => file.visit(offset - base, length, signal, copy),
    close: () => file.close(),
  })
  const handle = await pixels.openReadFileHandle("/image")
  const offset = BigInt(base) + image.offset
  const request = { ...image, handle, offset }
  const huge = { height: 0x7fff_ffff, stride: 0x7fff_ffff }
  try {
    for (const fields of [{ offset: offset + 1n }, { ...huge, offset: 0n }]) {
      const reading = pixels.readRects({ ...request, ...fields })
      await expect(reading).rejects.toMatchObject({ errno: Errno.EINVAL })
      expect(file.sizeCalls).toBe(0)
    }
    // Ending exactly at MAX_SAFE_INTEGER is valid, including the one-byte header.
    expect(new Uint8Array(await pixels.readRects(request))).toEqual(wanted)
  } finally {
    await end()
  }
})

test("limits apply across repeated damage and sparse columns, before allocating", async () => {
  const file = new FileParts(pattern())
  const { pixels, end } = pageWith(file)
  const handle = await pixels.openReadFileHandle("/image")
  const full = { x: 0, y: 0, width: 4096, height: 4096 }
  const frame = { handle, width: 4096, height: 4096, stride: 16384, bytesPerPixel: 4, offset: 0 }
  const overlap = { ...frame, rects: [full, full] }
  const column = { x: 0, y: 0, width: 1, height: 65_537 }
  const sparse = { ...frame, height: column.height, rects: [column] }
  for (const request of [overlap, sparse])
    await expect(pixels.readRects(request)).rejects.toMatchObject({ errno: Errno.ERANGE })
  expect(file.sizeCalls).toBe(0)
  expect(file.visits).toBe(0)
  await end()
})

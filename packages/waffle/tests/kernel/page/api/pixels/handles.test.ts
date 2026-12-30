import { expect, test } from "bun:test"
import { Errno, VfsErrnoError } from "../../../../../vfs/errno.ts"
import { FileParts, image, pageWith, pattern, wanted } from "./files.ts"

test("a number is retired immediately, its file only after the last accepted read", async () => {
  const file = new FileParts(pattern())
  const { pixels, end } = pageWith(file)
  const handle = await pixels.openReadFileHandle("/image")
  const gate = Promise.withResolvers<void>()
  file.beforeVisit = () => gate.promise
  const request = { ...image, handle }
  const reading = pixels.readRects(request)
  const closing = pixels.closeReadFileHandle(handle)
  try {
    await pixels.closeReadFileHandle(handle)
    await expect(pixels.readRects(request)).rejects.toMatchObject({ errno: Errno.EBADF })
    expect(file.closes).toBe(0)
    const other = new FileParts(pattern())
    const retained = await pixels.retain(async () => other)
    expect(retained).not.toBe(handle)
    await pixels.closeReadFileHandle(handle)
    expect(other.closes).toBe(0)
    const data = await pixels.readRects({ ...image, handle: retained })
    expect(new Uint8Array(data)).toEqual(wanted)
    await pixels.closeReadFileHandle(retained)
    expect(other.closes).toBe(1)
  } finally {
    gate.resolve()
    await closing
    await end()
  }
  expect(new Uint8Array(await reading)).toEqual(wanted)
  expect(file.closes).toBe(1)
})

test("the page drains a late retain without publishing its number", async () => {
  const file = new FileParts(pattern())
  const { pixels, end } = pageWith(file)
  const handle = await pixels.openReadFileHandle("/image")
  const late = new FileParts(pattern())
  const gate = Promise.withResolvers<FileParts>()
  const opening = pixels.retain(() => gate.promise)
  const stopped = end()
  gate.resolve(late)
  await expect(opening).rejects.toMatchObject({ errno: Errno.ECANCELED })
  await stopped
  expect(late.closes).toBe(1)
  expect(file.closes).toBe(1)
  await pixels.closeReadFileHandle(handle)
  expect(file.closes).toBe(1)
  await expect(pixels.openReadFileHandle("/image")).rejects.toThrow()
  await expect(pixels.createReadRectsPort()).rejects.toThrow()
  await expect(pixels.readRects({ ...image, handle })).rejects.toThrow()
})

test("save waits for the release of a file acquired after shutdown began", async () => {
  class Late extends FileParts {
    override async close(): Promise<void> {
      // Let every ready shutdown step run before the release finishes.
      await Bun.sleep(0)
      await super.close()
    }
  }
  const file = new Late(pattern())
  const { pixels, end } = pageWith(file)
  const atSave: number[] = []
  const opening = pixels.openReadFileHandle("/image")
  const stopped = end(() => atSave.push(file.closes))
  await expect(opening).rejects.toMatchObject({ errno: Errno.ECANCELED })
  await stopped
  expect(atSave).toEqual([1])
})

test("shutdown attempts every release and reports a file that failed to close", async () => {
  class Broken extends FileParts {
    override async close(): Promise<void> {
      await super.close()
      throw new VfsErrnoError(Errno.EIO)
    }
  }
  const bad = new Broken(pattern())
  const other = new FileParts(pattern())
  const { pixels, end } = pageWith(bad)
  await pixels.openReadFileHandle("/bad")
  await pixels.retain(async () => other)
  await expect(end()).rejects.toMatchObject({ errno: Errno.EIO })
  expect(bad.closes).toBe(1)
  expect(other.closes).toBe(1)
})

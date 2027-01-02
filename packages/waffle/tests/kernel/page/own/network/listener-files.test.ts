/** The files and pipes of one listener: who may use a number, and what becomes of a call when the listener closes. */
import { expect, spyOn, test } from "bun:test"
import { EACCES, EBADF, ECANCELED, EINVAL, EIO, ENOENT } from "../../../../../core/control/errno.ts"
import {
  RuntimeFileError,
  RuntimeFileFailure,
} from "../../../../../core/control/runtime-file-error.ts"
import { Errno, VfsErrnoError } from "../../../../../vfs/errno.ts"
import { nextTurn } from "../../../../../kernel/tables/sleep.ts"
import { image, wanted } from "../../api/pixels/files.ts"
import { codeOf, gate, listener, reader, USER } from "./listener-world.ts"

const MOST = 65_536
const read = async (pixels: ReturnType<typeof reader>["pixels"], handle: number) =>
  new Uint8Array(await pixels.readRects({ ...image, handle }))

test("a retained file outlives its ID, and only its own listener closes it", async () => {
  const { pixels, own, files, end } = listener()
  const other = listener(() => Promise.resolve(pixels))
  const id = await files.openFile(1, "image")
  const [file, again] = [await files.retainReadFileHandle(id), await files.retainReadFileHandle(id)]
  await files.release(id)
  expect(again).not.toBe(file)
  expect(await codeOf(other.files.closeReadFileHandle(file))).toBe(EBADF)
  expect(await read(pixels, file)).toEqual(wanted)
  await files.closeReadFileHandle(file)
  expect(await codeOf(files.closeReadFileHandle(file))).toBe(EBADF)
  expect(own.made.map(({ closes }) => closes)).toEqual([1, 0])
  // The end of the other listener takes nothing from this one.
  await other.files.end()
  expect(await read(pixels, again)).toEqual(wanted)
  await files.end()
  expect(own.made.map(({ closes }) => closes)).toEqual([1, 1])
  await expect(read(pixels, again)).rejects.toMatchObject({ errno: Errno.EBADF })
  await end()
})
test("an ID is protected before the reader has loaded, and free again when the load fails", async () => {
  const page = reader()
  const loading = Promise.withResolvers<typeof page.pixels>()
  let load = loading.promise
  const { own, files } = listener(() => load)
  const id = await files.openFile(1, "image")
  const early = files.retainReadFileHandle(id)
  expect(own.pins.get(id)).toBe(1)
  await files.release(id)
  loading.resolve(page.pixels)
  expect(await read(page.pixels, await early)).toEqual(wanted)
  expect(own.pins.get(id)).toBe(0)

  const next = await files.openFile(1, "image")
  load = Promise.reject(new VfsErrnoError(Errno.EIO, "no download"))
  expect(await codeOf(files.retainReadFileHandle(next))).toBe(EIO)
  expect(own.pins.get(next)).toBe(0)
  load = Promise.resolve(page.pixels)
  expect(await codeOf(files.retainReadFileHandle(next))).toBe(0)
  await files.end()
  await page.end()
})
test("a listener that closes doesn't wait for a reader that never loads", async () => {
  const { own, files, end } = listener(() => new Promise(() => {}))
  const id = await files.openFile(1, "image")
  const early = codeOf(files.retainReadFileHandle(id))
  await files.end()
  expect(await early).toBe(ECANCELED)
  expect(own.pins.get(id)).toBe(0)
  expect(own.made).toEqual([])
  await end()
})
test("a file that is retained too late is closed before the listener has ended", async () => {
  const { own, files, end } = listener()
  const id = await files.openFile(1, "image")
  const { promise, resolve } = gate()
  own.gate = promise
  own.isDeaf = true
  const late = codeOf(files.retainReadFileHandle(id))
  // It has to be on its way to a file. A listener that closes earlier than that has nothing to close.
  await Bun.sleep(0)
  let hasEnded = false
  const ending = files.end().then(() => void (hasEnded = true))
  await Bun.sleep(0)
  expect(hasEnded).toBe(false)
  resolve()
  await ending
  expect(own.made.map(({ closes }) => closes)).toEqual([1])
  expect(await late).toBe(ECANCELED)
  await end()
})
test("the end of the page and that of a listener don't wait for each other", async () => {
  const { own, files, end } = listener()
  const id = await files.openFile(1, "image")
  await files.retainReadFileHandle(id)
  own.gate = new Promise(() => {})
  const late = codeOf(files.retainReadFileHandle(id))
  // The reader ends first, and waits for whoever still retains something.
  await Bun.sleep(0)
  await end()
  expect(await late).toBe(ECANCELED)
  await files.end()
  expect(own.made.map(({ closes }) => closes)).toEqual([1])
})
test("a call that waits ends with its own signal or with the listener, and says so in the same way", async () => {
  const { own, files } = listener()
  const { read: from, write: to } = await files.createPipe()
  own.gate = new Promise(() => {})
  const stop = new AbortController()
  const [first, second] = [
    codeOf(files.readPipe(from, 1, stop.signal)),
    codeOf(files.writePipe(to, Uint8Array.of(1))),
  ]
  stop.abort()
  expect(await first).toBe(ECANCELED)
  expect(await codeOf(files.readPipe(from, 1, stop.signal))).toBe(ECANCELED)
  const ending = files.end()
  expect(await second).toBe(ECANCELED)
  await ending
  expect(own.hasEnded).toBe(true)
  for (const late of [files.createPipe(), files.release(from), files.closeReadFileHandle(1)])
    expect(await codeOf(late)).toBe(ECANCELED)
})
test("an ID that is made while the listener closes is given to nobody", async () => {
  const { own, files } = listener()
  const { promise, resolve } = gate()
  own.gate = promise
  const making = [
    codeOf(files.createPipe()),
    codeOf(files.createMemfd(new Uint8Array(1))),
    codeOf(files.openFile(1, "keymap")),
  ]
  const ending = files.end()
  resolve()
  await ending
  expect(await Promise.all(making)).toEqual([ECANCELED, ECANCELED, ECANCELED])
})
test("what a caller gives is checked and copied before anything waits", async () => {
  const { own, files } = listener()
  const { read: from, write: to } = await files.createPipe()
  const { promise, resolve } = gate()
  own.gate = promise
  const bytes = Uint8Array.of(1, 2, 3, 4)
  const writing = files.writePipe(to, bytes.subarray(1, 3))
  const making = files.createMemfd(bytes, { name: "€" })
  bytes.fill(9)
  resolve()
  expect(await writing).toBe(2)
  await making
  expect(own.asked).toEqual([
    Uint8Array.of(2, 3),
    [Uint8Array.of(1, 2, 3, 4), new TextEncoder().encode("€")],
  ])
  expect((own.asked[0] as Uint8Array).buffer.byteLength).toBe(2)

  for (const length of [0, -1, Number.NaN, 1.5, MOST + 1])
    expect(await codeOf(files.readPipe(from, length))).toBe(EINVAL)
  for (const wrong of [new Uint8Array(0), new Uint8Array(MOST + 1), "text" as never])
    expect(await codeOf(files.writePipe(to, wrong))).toBe(EINVAL)
  for (const name of [
    "",
    ".",
    "..",
    "a/b",
    "a\0b",
    "n".repeat(256),
    "€".repeat(86),
    "\ud800",
    1 as never,
  ])
    expect([name, await codeOf(files.openFile(1, name))]).toEqual([name, EINVAL])
  for (const name of ["n".repeat(250), "€".repeat(84), "a\0b", 1 as never])
    expect(await codeOf(files.createMemfd(bytes, { name }))).toBe(EINVAL)
  for (const offset of [-1n, 1n << 60n, 0 as never])
    expect(await codeOf(files.readAt(from, offset, 1))).toBe(EINVAL)
  own.asked.length = 0
  expect(await codeOf(files.openFile(5, "n".repeat(255)))).toBe(0)
  await files.createMemfd(bytes)
  expect(own.asked).toEqual([
    { directory: 5, name: "n".repeat(255), ...USER },
    [bytes, new TextEncoder().encode("host")],
  ])
  await files.end()
})
test("an error of the files has the number that a service knows, and the first cause", async () => {
  const { own, files } = listener()
  const cases = [
    [Errno.ENOENT, ENOENT],
    [Errno.EACCES, EACCES],
    [Errno.ENOTCAPABLE, EIO],
  ] as const
  for (const [linux, wasi] of cases) {
    const cause = new VfsErrnoError(linux)
    own.gate = Promise.reject(cause)
    await expect(files.openFile(1, "x")).rejects.toMatchObject({ errno: wasi, cause })
  }
  own.gate = Promise.resolve()
  await files.end()
})
test("a script that doesn't come is an error of the call and no fault of ours", async () => {
  const errors: unknown[] = []
  const report = spyOn(globalThis, "reportError")
  report.mockImplementation((error) => void errors.push(error))
  const missing = new RuntimeFileError(new URL("file:///reader"), RuntimeFileFailure.UNREACHABLE)
  const fault = new TypeError("ours")
  let load: Error = missing
  const { files, end } = listener(() => Promise.reject(load))
  const id = await files.openFile(1, "image")
  await expect(files.retainReadFileHandle(id)).rejects.toMatchObject({ errno: EIO, cause: missing })
  load = fault
  await expect(files.retainReadFileHandle(id)).rejects.toMatchObject({ errno: EIO, cause: fault })
  await nextTurn()
  expect(errors).toEqual([fault])
  await files.end()
  await end()
  report.mockRestore()
})
test("an end that fails still closes everything, and says why", async () => {
  const { own, files, end } = listener()
  const id = await files.openFile(1, "image")
  await files.retainReadFileHandle(id)
  await files.retainReadFileHandle(id)
  const broken = own.made[0]!
  broken.close = async () => {
    broken.closes++
    throw new VfsErrnoError(Errno.EIO)
  }
  await expect(files.end()).rejects.toMatchObject({ errno: Errno.EIO })
  expect(own.made.map(({ closes }) => closes)).toEqual([1, 1])
  expect(own.hasEnded).toBe(true)
  await end()
})

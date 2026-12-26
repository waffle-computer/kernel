/**
 * What a service of the page does with descriptors: files in memory, pipe ends, and the pixels of a file that it keeps.
 * `docs/unix-sockets.md` and `docs/guides/shared-memory-files.md` say what is right. A listener carries only bytes so
 * far, so each test is marked as failing, and the run says so once one passes.
 */
import { afterAll, afterEach, expect, test } from "bun:test"
import type { RuntimeLocalListener } from "../../../index.ts"
import type { Runtime } from "../../../runtime.ts"
import { type Made, makeRuntime } from "../../kernel/page/api/fake-worker.ts"
import { chooseForFile } from "../../kernel/scene.ts"

await chooseForFile(afterAll)

const FOLDER = "/tmp"
const NAME = "service"
/** The most that one read or write of a pipe takes. */
const CHUNK = 65_536
const MANY_BYTES = 4 * CHUNK
/** The longest name that `memfd_create` takes on Linux, in bytes. */
const LONGEST_NAME = 249
const encoder = new TextEncoder()
const decoder = new TextDecoder()

const made: Made[] = []
afterEach(async () => {
  for (const { runtime } of made.splice(0)) await runtime.dispose().catch(() => {})
})
function start(): Runtime {
  const all = makeRuntime({})
  made.push(all)
  return all.runtime
}
async function listen(runtime: Runtime, name = NAME): Promise<RuntimeLocalListener> {
  const network = await runtime.network()
  // As in a real system. The service isn't root, and makes its socket there.
  await runtime.filesystem.chmod(FOLDER, 0o777)
  const directory = await runtime.filesystem.directoryHandle(FOLDER)
  try {
    return await network.listenLocal({
      directory: directory.handle,
      name,
      credentials: { pid: 77, uid: 1000, gid: 1000 },
    })
  } finally {
    directory.release()
  }
}
/** The numbers of WASI, which the errors of the page carry. */
const ERRORS: Readonly<Record<number, string>> = {
  3: "EADDRINUSE",
  8: "EBADF",
  11: "ECANCELED",
  28: "EINVAL",
  44: "ENOENT",
  64: "EPIPE",
}
/** The same for `readRects`, whose errors have the numbers of Linux. */
const FILE_ERRORS: Readonly<Record<number, string>> = { 9: "EBADF", 22: "EINVAL" }
/** The name of the error that a call fails with, or `ok`. */
async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work
    return "ok"
  } catch (error) {
    const { errno = -1, name } = error as { readonly errno?: number; readonly name?: string }
    const names = name === "VfsErrnoError" ? FILE_ERRORS : ERRORS
    return names[errno] ?? String(error)
  }
}
const patternOf = (size: number): Uint8Array<ArrayBuffer> =>
  new Uint8Array(size).map((_, at) => (at * 31 + (at >> 8)) & 0xff)

/** An image of four bytes a pixel in a file, with four more at the end of each row. */
const IMAGE = { offset: 0, width: 4, height: 4, stride: 20, bytesPerPixel: 4 }
const image = patternOf(IMAGE.stride * IMAGE.height)
const RECTS = [{ x: 1, y: 1, width: 2, height: 3 }]
const PIXELS = Uint8Array.from([1, 2, 3].flatMap((y) => rowOf(y)))
function rowOf(y: number): number[] {
  const from = y * IMAGE.stride + IMAGE.bytesPerPixel
  return Array.from(image.subarray(from, from + 2 * IMAGE.bytesPerPixel))
}

test.failing("a name for a file in memory is checked, and so are its bytes", async () => {
  const listener = await listen(start())
  const bytes = encoder.encode("keymap")
  const named = (name: string): Promise<string> => codeOf(listener.createMemfd(bytes, { name }))
  expect(await named("xkb-keymap")).toBe("ok")
  expect(await named("")).toBe("ok")
  expect(await named("n".repeat(LONGEST_NAME))).toBe("ok")
  expect(await named("n".repeat(LONGEST_NAME + 1))).toBe("EINVAL")
  // Three bytes each, so fewer letters are too many bytes.
  expect(await named("€".repeat(LONGEST_NAME / 3))).toBe("ok")
  expect(await named("€".repeat(LONGEST_NAME / 3 + 1))).toBe("EINVAL")
  expect(await named("a\0b")).toBe("EINVAL")
  const text = "no bytes" as unknown as Uint8Array
  expect(await codeOf(listener.createMemfd(text))).toBe("EINVAL")
  expect(await codeOf(listener.createMemfd(new Uint8Array(0)))).toBe("ok")
  await listener.close()
})
test.failing("a file in memory that is being made ends with its listener", async () => {
  const listener = await listen(start())
  const making = codeOf(listener.createMemfd(new Uint8Array(MANY_BYTES)))
  await listener.close()
  expect(await making).toBe("ECANCELED")
  expect(await codeOf(listener.createMemfd(new Uint8Array(1)))).not.toBe("ok")
})
test.failing("many bytes go through a pipe of the page, and its end is seen", async () => {
  const listener = await listen(start())
  const { read, write } = await listener.createPipe()
  const all = patternOf(MANY_BYTES)
  const writing = (async () => {
    for (let at = 0; at < all.length;)
      at += await listener.writePipe(write, all.slice(at, at + CHUNK))
    await listener.release(write)
  })()
  const parts: number[] = []
  for (;;) {
    const part = await listener.readPipe(read, CHUNK)
    if (part.length === 0) break
    for (const byte of part) parts.push(byte)
  }
  await writing
  expect(parts.length).toBe(MANY_BYTES)
  expect(Uint8Array.from(parts)).toEqual(all)
  await listener.close()
})
test.failing(
  "a write to a pipe that nobody reads is EPIPE, and a released end is gone",
  async () => {
    const listener = await listen(start())
    const { read, write } = await listener.createPipe()
    expect(await listener.writePipe(write, encoder.encode("x"))).toBe(1)
    await listener.release(read)
    expect(await codeOf(listener.writePipe(write, encoder.encode("x")))).toBe("EPIPE")
    expect(await codeOf(listener.readPipe(read, 1))).toBe("EBADF")
    await listener.release(write)
    expect(await codeOf(listener.writePipe(write, encoder.encode("x")))).toBe("EBADF")
    await listener.close()
  },
)
test.failing(
  "the page reads pixels of a file that has no name any more, until it lets go",
  async () => {
    const runtime = start()
    const { filesystem } = runtime
    const listener = await listen(runtime)
    await filesystem.writeFile(`${FOLDER}/image`, image)
    const directory = await filesystem.directoryHandle(FOLDER)
    const sent = await listener.openFile(directory.handle, "image")
    directory.release()
    const handle = await listener.retainReadFileHandle(sent)
    await listener.release(sent)
    await filesystem.remove(`${FOLDER}/image`)
    const request = { ...IMAGE, handle, rects: RECTS }
    expect(new Uint8Array(await filesystem.readRects(request))).toEqual(PIXELS)

    const wrong = [
      { ...request, stride: 15 },
      { ...request, offset: -1 },
      { ...request, height: IMAGE.height + 1 },
      { ...request, rects: [{ x: 3, y: 0, width: 2, height: 1 }] },
      { ...request, width: Number.MAX_SAFE_INTEGER },
    ]
    for (const each of wrong) expect(await codeOf(filesystem.readRects(each))).toBe("EINVAL")

    await listener.closeReadFileHandle(handle)
    expect(await codeOf(filesystem.readRects(request))).toBe("EBADF")
    expect(await codeOf(listener.retainReadFileHandle(sent))).toBe("EBADF")
    const { read } = await listener.createPipe()
    expect(await codeOf(listener.retainReadFileHandle(read))).not.toBe("ok")
    await listener.close()
  },
)
test.failing("a name has one listener, and is free again when that one closes", async () => {
  const runtime = start()
  const first = await listen(runtime)
  expect(await codeOf(listen(runtime))).toBe("EADDRINUSE")
  await first.close()
  await runtime.filesystem.remove(`${FOLDER}/${NAME}`).catch(() => {})
  const second = await listen(runtime)
  await runtime.filesystem.writeFile(`${FOLDER}/keymap`, "keys")
  const directory = await runtime.filesystem.directoryHandle(FOLDER)
  expect(await codeOf(second.openFile(directory.handle, "keymap"))).toBe("ok")
  expect(await codeOf(second.openFile(directory.handle, "nothing"))).toBe("ENOENT")
  directory.release()
  await second.close()
  expect(decoder.decode(await runtime.filesystem.readFile(`${FOLDER}/keymap`))).toBe("keys")
})

/**
 * What a service of the page does with descriptors: files in memory, pipe ends, and the pixels of a file that it keeps.
 * `docs/unix-sockets.md` and `docs/guides/shared-memory-files.md` say what is right. With the core in TypeScript a listener
 * carries only bytes, so there each test is marked as failing, and the run says so once one passes.
 */
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test"
import type { RuntimeLocalListener } from "../../../index.ts"
import type { Runtime } from "../../../runtime.ts"
import { type Made, makeRuntime } from "../../kernel/page/api/fake-worker.ts"
import { isInRust } from "../../kernel/core/files.ts"
import { type Reply, Service, type Wish } from "../../kernel/page/api/network/service.ts"
import { ListenerFiles } from "../../../kernel/page/own/network/service/files.ts"
import { LocalOp } from "../../../kernel/page/types/network.ts"
import { nextTurn } from "../../../kernel/tables/sleep.ts"
import { chooseForFile } from "../../kernel/scene.ts"

await chooseForFile(afterAll)

const inRust = isInRust() ? test : test.failing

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
  mock.restore()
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
const CANCELED = 11
/** The numbers of WASI, which the errors of the page carry. */
const ERRORS: Readonly<Record<number, string>> = {
  3: "EADDRINUSE",
  8: "EBADF",
  [CANCELED]: "ECANCELED",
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

inRust("a name for a file in memory is checked, and so are its bytes", async () => {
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
inRust("a file in memory that is being made ends with its listener", async () => {
  const listener = await listen(start())
  const making = codeOf(listener.createMemfd(new Uint8Array(MANY_BYTES)))
  await listener.close()
  expect(await making).toBe("ECANCELED")
  expect(await codeOf(listener.createMemfd(new Uint8Array(1)))).not.toBe("ok")
})
inRust("many bytes go through a pipe of the page, and its end is seen", async () => {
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
inRust("a write to a pipe that nobody reads is EPIPE, and a released end is gone", async () => {
  const listener = await listen(start())
  const { read, write } = await listener.createPipe()
  expect(await listener.writePipe(write, encoder.encode("x"))).toBe(1)
  await listener.release(read)
  expect(await codeOf(listener.writePipe(write, encoder.encode("x")))).toBe("EPIPE")
  expect(await codeOf(listener.readPipe(read, 1))).toBe("EBADF")
  await listener.release(write)
  expect(await codeOf(listener.writePipe(write, encoder.encode("x")))).toBe("EBADF")
  await listener.close()
})
inRust("the page reads pixels of a file that has no name any more, until it lets go", async () => {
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
})
inRust("a name has one listener, and is free again when that one closes", async () => {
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

/** A file with the image, and its ID in this listener. */
async function sentImage(runtime: Runtime, listener: RuntimeLocalListener): Promise<string> {
  const { filesystem } = runtime
  await filesystem.writeFile(`${FOLDER}/image`, image)
  const directory = await filesystem.directoryHandle(FOLDER)
  try {
    return await listener.openFile(directory.handle, "image")
  } finally {
    directory.release()
  }
}
const pixelsOf = async (runtime: Runtime, handle: number): Promise<Uint8Array> =>
  new Uint8Array(await runtime.filesystem.readRects({ ...IMAGE, handle, rects: RECTS }))
/** The service in another realm: its port is moved, as for a Worker. */
function serviceOf({ port }: RuntimeLocalListener) {
  const moved = structuredClone(port, { transfer: [port] })
  const service = new Service(moved, () => {})
  return { port: moved, ask: (wish: Wish): Promise<Reply> => service.ask(wish) }
}

inRust(
  "a file that is retained before any other file call survives a release beside it",
  async () => {
    const runtime = start()
    const listener = await listen(runtime)
    const sent = await sentImage(runtime, listener)
    // The page's reader isn't loaded yet, and the release doesn't wait for that.
    const [handle] = await Promise.all([
      listener.retainReadFileHandle(sent),
      listener.release(sent),
    ])
    expect(await pixelsOf(runtime, handle)).toEqual(PIXELS)
    await listener.close()
    const request = { ...IMAGE, handle, rects: RECTS }
    expect(await codeOf(runtime.filesystem.readRects(request))).toBe("EBADF")
  },
)
inRust("no listener can use or close what another one has", async () => {
  const runtime = start()
  const [own, other] = [await listen(runtime), await listen(runtime, "other")]
  const sent = await sentImage(runtime, own)
  const handle = await own.retainReadFileHandle(sent)
  const { read, write } = await own.createPipe()
  expect(await codeOf(other.retainReadFileHandle(sent))).toBe("EBADF")
  expect(await codeOf(other.release(sent))).toBe("EBADF")
  expect(await codeOf(other.closeReadFileHandle(handle))).toBe("EBADF")
  expect(await codeOf(other.readPipe(read, 1))).toBe("EBADF")
  expect(await codeOf(other.release(write))).toBe("EBADF")
  await other.close()
  expect(await pixelsOf(runtime, handle)).toEqual(PIXELS)
  expect(await own.writePipe(write, encoder.encode("x"))).toBe(1)
  expect(await own.readPipe(read, 2)).toEqual(encoder.encode("x"))
  await own.close()
})
inRust("a service does the same over its port, and its numbers are the page's", async () => {
  const runtime = start()
  const listener = await listen(runtime)
  const sent = await sentImage(runtime, listener)
  const { ask } = serviceOf(listener)
  const part = { op: LocalOp.Read, handle: sent, offset: 4n, length: 8 } as const
  expect(await ask(part)).toMatchObject({ errno: 0, data: image.slice(4, 12) })
  const { file } = await ask({ op: LocalOp.RetainFile, handle: sent })
  expect(await ask({ op: LocalOp.Release, handle: sent })).toMatchObject({ errno: 0 })
  expect(ERRORS[(await ask(part)).errno]).toBe("EBADF")
  expect(await pixelsOf(runtime, file!)).toEqual(PIXELS)
  expect(await ask({ op: LocalOp.CloseFile, file: file! })).toMatchObject({ errno: 0 })
  expect(ERRORS[(await ask({ op: LocalOp.CloseFile, file: file! })).errno]).toBe("EBADF")

  const { pipe } = await ask({ op: LocalOp.CreatePipe })
  const { read, write } = pipe!
  const waiting = ask({ op: LocalOp.ReadPipe, handle: read, maxBytes: 9 })
  // The first one had the number 1, and each request counts on.
  expect(await ask({ op: LocalOp.CancelPipe, request: 8 })).toMatchObject({ errno: 0 })
  expect(ERRORS[(await waiting).errno]).toBe("ECANCELED")
  const data = encoder.encode("bytes")
  expect(await ask({ op: LocalOp.WritePipe, handle: write, data })).toMatchObject({ count: 5 })
  await ask({ op: LocalOp.Release, handle: write })
  const all = { op: LocalOp.ReadPipe, handle: read, maxBytes: CHUNK } as const
  expect(await ask(all)).toMatchObject({ errno: 0, data })
  expect(await ask(all)).toMatchObject({ errno: 0, data: new Uint8Array(0) })
  await listener.close()
})
inRust("the end of the page cancels a retain of a service", async () => {
  const runtime = start()
  const listener = await listen(runtime)
  const sent = await sentImage(runtime, listener)
  const errors: unknown[] = []
  spyOn(globalThis, "reportError").mockImplementation((error) => void errors.push(error))
  // The page ends in the very step in which the call has begun. What is only posted by then mostly comes too late.
  const files = ListenerFiles.prototype
  const retain = files.retainReadFileHandle
  let ending: Promise<void> | undefined
  spyOn(files, "retainReadFileHandle").mockImplementation(function (this: ListenerFiles, id) {
    const retaining = retain.call(this, id)
    ending = runtime.dispose()
    return retaining
  })
  const { errno } = await serviceOf(listener).ask({ op: LocalOp.RetainFile, handle: sent })
  expect(errno).toBe(CANCELED)
  await ending
  await nextTurn()
  expect(errors).toEqual([])
})
inRust.each(["close", "dispose", "loss"])(
  "%s answers what waits, and leaves nothing of the listener",
  async (how) => {
    const runtime = start()
    const listener = await listen(runtime)
    const sent = await sentImage(runtime, listener)
    const handle = await listener.retainReadFileHandle(sent)
    const { port, ask } = serviceOf(listener)
    const { pipe } = await ask({ op: LocalOp.CreatePipe })
    const reading = codeOf(listener.readPipe(pipe!.read, 1))
    const asked = ask({ op: LocalOp.RetainFile, handle: sent })
    if (how === "loss") port.close()
    else await (how === "close" ? listener : { close: () => runtime.dispose() }).close()
    expect(await reading).toBe("ECANCELED")
    // Its answer may have been first. Then the end has closed the number.
    if (how !== "loss") expect([0, CANCELED]).toContain((await asked).errno)
    if (how === "dispose") return
    await listener.close()
    const request = { ...IMAGE, handle, rects: RECTS }
    expect(await codeOf(runtime.filesystem.readRects(request))).toBe("EBADF")
    // The name is free, so the next service can come at once.
    await (await listen(runtime)).close()
  },
)

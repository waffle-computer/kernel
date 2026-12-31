/**
 * Pipes that a service of the page makes: who may use an end, and what ends a call that waits. `docs/unix-sockets.md` says
 * what is right. With the core in TypeScript there are none, so there each test is marked as failing. What goes
 * through them is in `../descriptors/local-services.test.ts`.
 */
import { afterAll, afterEach, expect, test } from "bun:test"
import type { RuntimeLocalListener } from "../../../index.ts"
import type { Runtime } from "../../../runtime.ts"
import { isInRust } from "../../kernel/core/files.ts"
import { endWorlds, World } from "../../kernel/page/api/catalog/world.ts"
import { chooseForFile } from "../../kernel/scene.ts"

await chooseForFile(afterAll)

const inRust = isInRust() ? test : test.failing

afterEach(endWorlds)

/** The most that one read or write takes. */
const CHUNK = 65_536
const BYTE = Uint8Array.of(7)
/** The numbers of WASI, which the errors of the page carry. */
const ERRORS: Readonly<Record<number, string>> = {
  8: "EBADF",
  11: "ECANCELED",
  28: "EINVAL",
  64: "EPIPE",
}
async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work
    return "ok"
  } catch (error) {
    return ERRORS[(error as { readonly errno?: number }).errno ?? -1] ?? String(error)
  }
}
async function listen(runtime: Runtime, name: string): Promise<RuntimeLocalListener> {
  const network = await runtime.network()
  // As in a real system. The service isn't root, and makes its socket there.
  await runtime.filesystem.chmod("/tmp", 0o777)
  const directory = await runtime.filesystem.directoryHandle("/tmp")
  try {
    const credentials = { pid: 0, uid: 1000, gid: 1000 }
    return await network.listenLocal({ directory: directory.handle, name, credentials })
  } finally {
    directory.release()
  }
}
/** A pipe that takes nothing more. */
async function fullPipe(listener: RuntimeLocalListener) {
  const pipe = await listener.createPipe()
  let written = 0
  for (;;) {
    const stop = new AbortController()
    const writing = listener.writePipe(pipe.write, new Uint8Array(CHUNK), stop.signal)
    // A write that has room answers before the next call does, on the same channel.
    const next = listener.createPipe()
    const count = await Promise.race([writing, next.then(() => 0)])
    stop.abort()
    const last = count || (await writing.catch(() => 0))
    if (last === 0) return { ...pipe, written }
    written += last
  }
}

inRust("an end works in its own direction, for its own service, and for up to 64 KiB", async () => {
  const { runtime } = new World()
  const listener = await listen(runtime, "service")
  const other = await listen(runtime, "other")
  const { read, write } = await listener.createPipe()
  expect(await codeOf(other.readPipe(read, 1))).toBe("EBADF")
  expect(await codeOf(other.writePipe(write, BYTE))).toBe("EBADF")
  expect(await codeOf(listener.readPipe(write, 1))).not.toBe("ok")
  expect(await codeOf(listener.writePipe(read, BYTE))).not.toBe("ok")
  for (const length of [0, -1, Number.NaN, 1.5, CHUNK + 1])
    expect(await codeOf(listener.readPipe(read, length))).toBe("EINVAL")
  for (const length of [0, CHUNK + 1])
    expect(await codeOf(listener.writePipe(write, new Uint8Array(length)))).toBe("EINVAL")
  // A read that waits takes what comes, also when that is less than it wants.
  const reading = listener.readPipe(read, 3)
  expect(await listener.writePipe(write, Uint8Array.of(2, 3))).toBe(2)
  expect(await reading).toEqual(Uint8Array.of(2, 3))
})
inRust("a call that is given up is ECANCELED, and its end works again", async () => {
  const listener = await listen(new World().runtime, "service")
  const { read, write } = await listener.createPipe()
  const stop = new AbortController()
  const reading = codeOf(listener.readPipe(read, 1, stop.signal))
  // One at a time for each end.
  expect(await codeOf(listener.readPipe(read, 1))).not.toBe("ok")
  stop.abort()
  expect(await reading).toBe("ECANCELED")
  expect(await listener.writePipe(write, BYTE)).toBe(1)
  expect(await listener.readPipe(read, 1)).toEqual(BYTE)

  const full = await fullPipe(listener)
  expect(full.written).toBeGreaterThan(0)
  const stopWrite = new AbortController()
  const writing = codeOf(listener.writePipe(full.write, BYTE, stopWrite.signal))
  stopWrite.abort()
  expect(await writing).toBe("ECANCELED")
  let rest = full.written
  while (rest > 0) rest -= (await listener.readPipe(full.read, Math.min(rest, CHUNK))).length
  expect(await listener.writePipe(full.write, BYTE)).toBe(1)
  expect(await listener.readPipe(full.read, CHUNK)).toEqual(BYTE)
})
inRust.each(["release", "close", "dispose"])(
  "%s ends a read of an empty pipe and a write to a full one",
  async (how) => {
    const { runtime } = new World()
    const listener = await listen(runtime, "service")
    const empty = await listener.createPipe()
    const full = await fullPipe(listener)
    const waiting = [
      codeOf(listener.readPipe(empty.read, 1)),
      codeOf(listener.writePipe(full.write, BYTE)),
    ]
    const ends: Record<string, () => Promise<unknown>> = {
      // Both ends of the empty one at once.
      release: () =>
        Promise.all([empty.read, empty.write, full.write].map((end) => listener.release(end))),
      close: () => listener.close(),
      dispose: () => runtime.dispose(),
    }
    await ends[how]!()
    expect(await Promise.all(waiting)).toEqual(["ECANCELED", "ECANCELED"])
  },
)

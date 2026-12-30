/** The four calls for pixels as a product makes them: on a whole runtime, with real files that programs write and read. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { VfsReadRectsClient } from "../../../../../index.ts"
import type { ReadRectsRequest } from "../../../../../kernel/page/types/files.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { Access } from "../../../core.ts"
import { Core } from "../../../core/builds.ts"
import { chooseForFile } from "../../../scene.ts"
import { failureOf } from "../catalog/world.ts"
import { type Made, makeRuntime } from "../fake-worker.ts"
import { image, pattern, wanted } from "../pixels/files.ts"

const core = await chooseForFile(afterAll)
/** Only the core in Rust can look at one place of a file for the page. */
const testInRust = test.skipIf(core === Core.TYPESCRIPT)

const made: Made[] = []
afterEach(async () => {
  for (const { runtime } of made.splice(0)) await runtime.dispose().catch(() => {})
})
const PATH = "/tmp/image"
/** The files are in blocks of it. */
const BLOCK_BYTES = 65_536
const CALLS = ["openReadFileHandle", "closeReadFileHandle", "readRects", "createReadRectsPort"]

function start(): Made {
  const all = makeRuntime({})
  made.push(all)
  return all
}
type Read = (request: ReadRectsRequest) => Promise<Uint8Array>
/** The same file, read by the page and through a port. */
async function reading(bytes = pattern()) {
  const { runtime, beside } = start()
  const { filesystem } = runtime
  await filesystem.writeFile(PATH, bytes)
  const handle = await filesystem.openReadFileHandle(PATH)
  const client = new VfsReadRectsClient(await filesystem.createReadRectsPort())
  const direct: Read = async (request) => new Uint8Array(await filesystem.readRects(request))
  const byPort: Read = async (request) => new Uint8Array(await client.readRects(request))
  return { runtime, beside, filesystem, handle, client, ways: [direct, byPort] }
}
/** What a loop over single bytes finds. */
function packed(bytes: Uint8Array, request: Omit<ReadRectsRequest, "handle">): Uint8Array {
  const { offset, stride, bytesPerPixel, rects } = request
  const out: number[] = []
  for (const { x, y, width, height } of rects)
    for (let at = 0; at < width * height * bytesPerPixel; at++) {
      const row = y + Math.floor(at / (width * bytesPerPixel))
      const column = x * bytesPerPixel + (at % (width * bytesPerPixel))
      out.push(bytes[Number(offset) + row * stride + column]!)
    }
  return Uint8Array.from(out)
}

test("a runtime has the four calls as its own, and closing needs no open file", async () => {
  const { filesystem } = start().runtime
  for (const call of CALLS) expect(Object.hasOwn(filesystem, call)).toBe(true)
  const { closeReadFileHandle } = filesystem
  await closeReadFileHandle(1)
})
testInRust("the page and a port read the same rows, with repeated, empty and no damage", async () => {
  const { handle, ways } = await reading()
  const rects = image.rects.concat([
    { x: 3, y: 3, width: 0, height: 0 },
    { x: 0, y: 1, width: 2, height: 1 },
    { x: 1, y: 0, width: 1, height: 1 },
  ])
  for (const read of ways) {
    expect(await read({ ...image, handle })).toEqual(wanted)
    expect(await read({ ...image, handle, rects })).toEqual(packed(pattern(), { ...image, rects }))
    expect(await read({ ...image, handle, rects: [] })).toEqual(new Uint8Array(0))
  }
})
testInRust("cells of any size, and rows and cells that cross the blocks of the file", async () => {
  const bytes = Uint8Array.from({ length: 3 * BLOCK_BYTES }, (_, at) => (at * 31 + (at >> 8)) & 255)
  const { handle, ways } = await reading(bytes)
  for (const bytesPerPixel of [1, 2, 3, 4, 8]) {
    const [width, height] = [500, 20]
    const stride = width * bytesPerPixel + 5
    // The boundary lies inside a cell of the tenth row.
    const offset = BLOCK_BYTES - 9 * stride - 10 * bytesPerPixel - 1
    const rects = [
      { x: 3, y: 0, width: 400, height },
      { x: 0, y: 8, width, height: 3 },
    ]
    const request = { offset, width, height, stride, bytesPerPixel, rects }
    const whole = { ...request, stride: width * bytesPerPixel, rects: [{ x: 0, y: 0, width, height }] }
    for (const each of [request, whole])
      for (const read of ways) expect(await read({ ...each, handle })).toEqual(packed(bytes, each))
  }
})
testInRust("a wrong image is EINVAL and an unknown number EBADF, on both ways", async () => {
  const { handle, ways } = await reading()
  const rect = { x: 0, y: 0, width: 1, height: 1 }
  const wrong = [
    { offset: -1 },
    { offset: 2 },
    { stride: 5 },
    { height: 4 },
    { width: 0 },
    { bytesPerPixel: 2.5 },
    { rects: [{ ...rect, x: 3 }] },
    { rects: Array.from({ length: 1025 }, () => rect) },
  ]
  for (const read of ways) {
    for (const fields of wrong) {
      const failed = await failureOf(read({ ...image, handle, ...fields }))
      expect(failed).toMatchObject({ errno: Errno.EINVAL })
    }
    const other = await failureOf(read({ ...image, handle: handle + 1 }))
    expect(other).toMatchObject({ errno: Errno.EBADF })
    expect(await read({ ...image, handle })).toEqual(wanted)
  }
})
testInRust("only a file that is there and can be read opens", async () => {
  const { filesystem } = start().runtime
  const missing = await failureOf(filesystem.openReadFileHandle("/tmp/none"))
  expect(missing).toMatchObject({ errno: Errno.ENOENT })
  const directory = await failureOf(filesystem.openReadFileHandle("/tmp"))
  expect(directory).toMatchObject({ errno: Errno.EISDIR })
})
testInRust("an open finds what the page has just written, also when nobody waited for that", async () => {
  const { filesystem } = start().runtime
  const writing = filesystem.writeFile(PATH, pattern())
  const handle = await filesystem.openReadFileHandle(PATH)
  expect(new Uint8Array(await filesystem.readRects({ ...image, handle }))).toEqual(wanted)
  await writing
})
testInRust("the file stays the same one when its name moves, goes away and comes back", async () => {
  const { filesystem, handle, ways } = await reading()
  await filesystem.move(PATH, "/tmp/other")
  await filesystem.writeFile(PATH, pattern().fill(1))
  for (const read of ways) expect(await read({ ...image, handle })).toEqual(wanted)
  await filesystem.remove("/tmp/other")
  for (const read of ways) expect(await read({ ...image, handle })).toEqual(wanted)
})
testInRust("a program sees no change of its position, and the page sees what it writes", async () => {
  const { beside, handle, ways } = await reading()
  const { system } = beside
  const fd = system.open(PATH, { access: Access.Read | Access.Write })
  const two = new Uint8Array(2)
  for (const at of [0, 2]) {
    expect(system.readFrom(fd, two)).toBe(2)
    expect(two).toEqual(pattern().slice(at, at + 2))
    for (const read of ways) expect(await read({ ...image, handle })).toEqual(wanted)
  }
  // Bytes 4 and 5 are the program's next ones, and the last pixel of the first row that is wanted here is 5 and 6.
  expect(system.writeTo(fd, Uint8Array.of(99, 98))).toBe(2)
  const changed = pattern()
  changed.set([99, 98], 4)
  for (const read of ways)
    expect(await read({ ...image, handle })).toEqual(packed(changed, image))
  expect(system.readFrom(fd, two)).toBe(2)
  expect(two).toEqual(pattern().slice(6, 8))
  // The program ends its use, and the page's file stays open.
  expect(system.close(fd)).toBe(0)
  expect(system.unlink(PATH)).toBe(0)
  for (const read of ways) expect(await read({ ...image, handle })).toEqual(packed(changed, image))
})
testInRust("a file that became too short is EINVAL until it is long enough again", async () => {
  const { beside, handle, ways } = await reading()
  const { system } = beside
  const fd = system.open(PATH, { access: Access.Read | Access.Write })
  const { by } = beside.world
  expect(by.truncate(system.task, fd, pattern().length - 1)).toBe(0)
  for (const read of ways)
    expect(await failureOf(read({ ...image, handle }))).toMatchObject({ errno: Errno.EINVAL })
  expect(by.truncate(system.task, fd, pattern().length)).toBe(0)
  const last = pattern()
  last[last.length - 1] = 0
  for (const read of ways) expect(await read({ ...image, handle })).toEqual(packed(last, image))
  expect(system.close(fd)).toBe(0)
})
testInRust("a closed number is gone for both ways, and a closed port leaves the number open", async () => {
  const { filesystem, handle, client, ways } = await reading()
  await filesystem.closeReadFileHandle(handle)
  await filesystem.closeReadFileHandle(handle)
  for (const read of ways)
    expect(await failureOf(read({ ...image, handle }))).toMatchObject({ errno: Errno.EBADF })
  const next = await filesystem.openReadFileHandle(PATH)
  expect(next).toBeGreaterThan(handle)
  client.close()
  expect(new Uint8Array(await filesystem.readRects({ ...image, handle: next }))).toEqual(wanted)
})
testInRust("the end of the runtime takes open files and ports with it", async () => {
  const { runtime, filesystem, handle, client } = await reading()
  await runtime.dispose()
  const late = await failureOf(client.readRects({ ...image, handle }))
  expect(late).toMatchObject({ errno: Errno.EBADF })
  expect(await failureOf(filesystem.readRects({ ...image, handle }))).toBeInstanceOf(Error)
  expect(await failureOf(filesystem.openReadFileHandle(PATH))).toBeInstanceOf(Error)
  await filesystem.closeReadFileHandle(handle)
})

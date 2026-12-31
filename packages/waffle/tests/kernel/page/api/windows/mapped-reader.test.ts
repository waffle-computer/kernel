/** The page's calls for pixels on files that programs have mapped, by name and as a listener keeps them. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { pixelsFor } from "../../../../../kernel/page/api/pixels/registry.ts"
import { retainPixelFile } from "../../../../../kernel/page/api/pixels/source.ts"
import { pixelsOf } from "../../../../../kernel/page/api/windows.ts"
import { VfsReadRectsClient } from "../../../../../vfs/worker/read-rects-port.ts"
import { Access } from "../../../../../kernel/tables/layout.ts"
import { Core } from "../../../core/builds.ts"
import { chooseForFile } from "../../../scene.ts"
import { patiently } from "../../beside.ts"
import { PAGE } from "../pixels/mapper.ts"
import { sourcePage } from "../pixels/source-page.ts"
import { packed } from "./packed.ts"

const core = await chooseForFile(afterAll)
const testInRust = test.skipIf(core === Core.TYPESCRIPT)
/** Ended after the test, because that ends the played programs too. */
const ends: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const end of ends.splice(0)) await end()
})
const PATH = "/tmp/image"
const SIZE = 3 * PAGE
/** Its rows begin before the mapped part and end behind it. Each edge is inside a pixel: in row 1, and in row 66. */
const image = {
  offset: PAGE - 1002,
  width: 300,
  height: 70,
  stride: 1000,
  bytesPerPixel: 3,
  rects: [
    { x: 0, y: 0, width: 300, height: 70 },
    { x: 7, y: 20, width: 5, height: 3 },
  ],
}

testInRust("the page and a port see a mapped part, and the sender's position stays", async () => {
  const { page, end, beside, mapper } = await sourcePage()
  ends.push(end)
  const bytes = Uint8Array.from({ length: SIZE }, (_, at) => (at * 7 + (at >> 8) * 31) & 255)
  await patiently(() => beside.root.put(PATH, bytes, 0o666))
  const { task } = mapper
  const sender = beside.programIn(task.slot)
  const fd = sender.open(PATH, { access: Access.Read | Access.Write })
  const { home } = await mapper.map(fd, PAGE)
  // Only the mapped part has these. The store still has the old bytes.
  for (const [from, to] of [
    [0, 5000],
    [PAGE - 5000, PAGE],
  ] as const) {
    home.fill(200, from, to)
    bytes.fill(200, PAGE + from, PAGE + to)
  }

  // A listener comes first, with the same open file as the sender.
  const pixels = pixelsFor(page)
  const receiver = beside.programIn(beside.fork(task).slot)
  let closes = 0
  const close = async (): Promise<void> => {
    closes++
    expect(receiver.close(fd)).toBe(0)
  }
  const sent = { slot: receiver.task.slot, fd, close }
  const kept = await (await pixels.load()).retain((signal) => retainPixelFile(page, sent, signal))
  const calls = pixelsOf(page)
  const opened = await calls.openReadFileHandle(PATH)
  expect(opened).not.toBe(kept)

  const client = new VfsReadRectsClient(await calls.createReadRectsPort())
  const three = new Uint8Array(3)
  for (const at of [0, 3]) {
    expect(sender.readFrom(fd, three)).toBe(3)
    expect(three).toEqual(bytes.slice(at, at + 3))
    for (const handle of [kept, opened]) {
      const direct = new Uint8Array(await calls.readRects({ ...image, handle }))
      expect(direct).toEqual(packed(bytes, image))
      const byPort = new Uint8Array(await client.readRects({ ...image, handle }))
      expect(byPort).toEqual(packed(bytes, image))
    }
  }
  client.close()
  await pixels.loaded?.closeReadFileHandle(kept)
  await calls.closeReadFileHandle(kept)
  expect(closes).toBe(1)
  expect(mapper.errors).toEqual([])
})

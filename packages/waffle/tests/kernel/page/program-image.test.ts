/** Each program must have the same bytes in the image as in the hash that identifies it. */
import { expect, onTestFinished, spyOn, test } from "bun:test"
import { loadImage, SystemImage } from "../../../kernel/late/system-image.ts"

const FIRST = { id: "first", path: "/bin/first", aliases: [] }
const LAST = { id: "last", path: "/bin/last", aliases: ["/other"] }

test("the image keeps the bytes submitted for hashing and the order of the program list", async () => {
  const earlier = Uint8Array.of(1, 2)
  const later = Uint8Array.of(3, 4, 5)
  const { subtle } = crypto
  const digest = subtle.digest.bind(subtle)
  const hashing = Promise.withResolvers<void>()
  const compared = spyOn(subtle, "digest").mockImplementation((...given) => {
    const pending = digest(...given)
    hashing.resolve()
    return pending
  })
  onTestFinished(() => compared.mockRestore())
  const slow = Promise.withResolvers<Uint8Array>()
  const bytesOf = (id: string) => (id === FIRST.id ? slow.promise : Promise.resolve(later))
  const image = loadImage([FIRST, LAST], bytesOf)
  slow.resolve(earlier)
  await hashing.promise
  // Once hashing is underway the downloader can reuse one buffer and transfer the other.
  earlier.fill(0)
  structuredClone(later.buffer, { transfer: [later.buffer] })
  expect(later.byteLength).toBe(0)
  const built = new SystemImage(await image)
  expect(compared).toHaveBeenCalledTimes(2)
  expect(built.entries.map(({ name, at, paths }) => ({ name, at, paths }))).toEqual([
    { name: FIRST.id, at: 0, paths: [FIRST.path] },
    { name: LAST.id, at: earlier.length, paths: [LAST.path, "/other"] },
  ])
  expect(built.bytesOf(0)).toEqual(Uint8Array.of(1, 2))
  expect(built.bytesOf(1)).toEqual(Uint8Array.of(3, 4, 5))
  expect(await built.copiedIn(built.bytesOf(0))).toBe(0)
  expect(await built.copiedIn(built.bytesOf(1))).toBe(1)
})

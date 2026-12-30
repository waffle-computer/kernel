/** Whole files that the page writes while a program has them mapped, and what stays of the old ones when there is no room. */
import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { serveFiles } from "../../../../kernel/shared-memory/files/page.ts"
import { Pages } from "../../../../kernel/shared-memory/calls.ts"
import { PageStore } from "../../../../kernel/page/own/store.ts"
import { Errno } from "../../../../vfs/errno.ts"
import { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { chooseForFile } from "../../scene.ts"
import { Core } from "../builds.ts"
import { CREATE } from "../disk-volume.ts"
import { File, PATH } from "../mapping-pages/file.ts"
import { OwnPage } from "../own-page.ts"
import { bytesOf, readAt, resize } from "../programs.ts"
import { Crowd, HOME, PAGE, PART, Shared, SIZE } from "./shared.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const LONG = 2 * PART
/** The page's own files are those of a real page, with its turns. */
class Written extends Shared {
  readonly own = new OwnPage(this.file.h.world)
  readonly contents = new PageStore(this.own.files).contents
  readonly crowd = new Crowd(this.file.h)

  constructor(file?: File) {
    super(file)
    serveFiles(this.own.core, this.buffers, () => this.publish)
  }
  get times(): number[] {
    return Array.from(this.own.factsOf(PATH).times)
  }
  /** Somebody takes all pages that are left as soon as the first byte of the page is about to go into the part. */
  crowdLater(): void {
    this.beforeRaise = () => {
      this.beforeRaise = () => {}
      this.crowd.fill()
    }
  }
  /** What programs see. */
  now(): Uint8Array<ArrayBuffer> {
    const { h, fd, home } = this.file
    const { size } = h.look(PATH)
    const all = new Uint8Array(size)
    all.set(home.subarray(0, Math.min(size, PART)))
    if (size <= PART) return all
    expect(readAt(h, fd, PART, size - PART)).toBe(0)
    all.set(bytesOf(h), PART)
    return all
  }
}
/** Most of the part is behind the end of the file. */
function short(): File {
  const h = new Hand(false)
  const fd = h.open(PATH, CREATE)
  expect(resize(h, fd, PAGE)).toBe(0)
  const file = new File(h, fd)
  file.run(Pages.Load)
  file.home.fill(HOME, 0, PAGE)
  return file
}
const some = (length: number): Uint8Array<ArrayBuffer> =>
  Uint8Array.from({ length }, (_, i) => 1 + (i % 250))
const errnoOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => 0,
    (error: { errno?: unknown }) => error.errno ?? error,
  )

inRust("new contents over a mapped file, longer and shorter than the old ones", async () => {
  const w = new Written()
  for (const length of [SIZE, LONG + 5, SIZE - 1, PAGE + 1, 5, 0, LONG]) {
    const bytes = some(length)
    await w.contents.write(PATH, bytes)
    expect(w.now()).toEqual(bytes)
    expect(await errnoOf(w.contents.writeIf(PATH, bytes, bytes))).toBe(0)
  }
  w.file.free()
})

inRust("a mapped file keeps its contents when there is no room for longer ones", async () => {
  const w = new Written(short())
  const old = w.now()
  w.crowdLater()
  expect(await errnoOf(w.contents.write(PATH, some(LONG)))).toBe(Errno.ENOSPC)
  expect(w.raised).toBeGreaterThan(0)
  expect(w.now()).toEqual(old)
  w.file.free()
})

inRust(
  "new contents of a mapped file have all their room before the first byte changes",
  async () => {
    const w = new Written()
    w.crowdLater()
    await w.contents.write(PATH, some(SIZE))
    expect(w.now()).toEqual(some(SIZE))
    w.file.free()
  },
)

inRust("without room for its holes a mapped file stays as it is", async () => {
  const w = new Written()
  const old = w.now()
  w.crowd.fill()
  for (const length of [SIZE, PART, 2 * PAGE])
    expect(await errnoOf(w.contents.write(PATH, some(length)))).toBe(Errno.ENOSPC)
  expect(await errnoOf(w.contents.writeIf(PATH, old, some(PART)))).toBe(Errno.ENOSPC)
  expect(w.raised).toBe(0)
  expect(w.now()).toEqual(old)
  w.file.free()
})

inRust("contents that have to be as expected change a mapped file as a whole, or not", async () => {
  for (const length of [SIZE, PART - 1, LONG]) {
    const w = new Written()
    const old = w.now()
    const other = old.slice()
    other[SIZE - 1]!++
    const { times } = w
    expect(await errnoOf(w.contents.writeIf(PATH, other, some(length)))).toBe(Errno.EAGAIN)
    expect(w.times).toEqual(times)
    expect(w.now()).toEqual(old)
    if (length <= SIZE) w.crowdLater()
    await w.contents.writeIf(PATH, old, some(length))
    expect(w.now()).toEqual(some(length))
    w.file.free()
  }
})

inRust(
  "a program that writes while the page takes the room makes the contents others",
  async () => {
    const w = new Written()
    const old = w.now()
    const { rust } = w.own
    const reserve = rust.reserve.bind(rust)
    rust.reserve = (...given) => {
      const answer = reserve(...given)
      w.file.home[7] = 1
      return answer
    }
    expect(await errnoOf(w.contents.writeIf(PATH, old, some(SIZE)))).toBe(Errno.EAGAIN)
    old[7] = 1
    expect(w.now()).toEqual(old)
    w.file.free()
  },
)

inRust("a file that somebody cuts while the page takes the room doesn't grow again", async () => {
  const w = new Written()
  await w.contents.write(PATH, some(LONG))
  const { rust } = w.own
  const reserve = rust.reserve.bind(rust)
  let steps = 0
  rust.reserve = (handle, ...given) => {
    const answer = reserve(handle, ...given)
    if (steps++ === 0) expect(rust.truncate(handle, PAGE)).toBe(0)
    return answer
  }
  expect(await errnoOf(w.contents.writeIf(PATH, some(LONG), some(LONG)))).toBe(Errno.EAGAIN)
  expect(steps).toBe(1)
  expect(w.now()).toEqual(some(PAGE))
  w.file.free()
})

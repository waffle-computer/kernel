/** Whole files that the page writes while a program has them mapped, and what stays of the old ones when there is no room. */
import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { serveFiles } from "../../../../kernel/shared-memory/files/page.ts"
import { PageStore } from "../../../../kernel/page/own/store.ts"
import { Errno } from "../../../../vfs/errno.ts"
import { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { chooseForFile } from "../../scene.ts"
import { makeWorld } from "../../world.ts"
import { Core } from "../builds.ts"
import { type File, PATH } from "../mapping-pages/file.ts"
import { OwnPage } from "../own-page.ts"
import { bytesOf, readAt } from "../programs.ts"
import { Crowd, inTwoParts, PAGE, PART, Shared, short, SIZE } from "./shared.ts"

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
    const { size } = this.file.h.look(PATH)
    const all = new Uint8Array(size)
    for (let at = 0; at < size; at += PAGE) {
      const count = Math.min(PAGE, size - at)
      all.set(this.homeAt(at)?.subarray(0, count) ?? this.pageAt(at, count), at)
    }
    return all
  }
  private homeAt(at: number): Uint8Array | undefined {
    const from = at - (at % PART)
    const file = from === 0 ? this.file : this.others.find((other) => from === other.from)
    return file?.home.subarray(at - from)
  }
  private pageAt(at: number, count: number): Uint8Array {
    const { h, fd } = this.file
    expect(readAt(h, fd, at, count)).toBe(0)
    return bytesOf(h)
  }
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

/** The other part begins `from` there on. */
function twice(size: number, from: number, h?: Hand): Written {
  const { file, second } = inTwoParts(size, from, h)
  const w = new Written(file)
  w.others.push(second)
  return w
}
inRust("shorter contents of a file with two mapped parts are all that is left", async () => {
  for (const length of [LONG - 1, PART + 5, PART, PAGE + 1, 5, 0]) {
    const w = twice(LONG, PART)
    await w.contents.write(PATH, some(length))
    expect(w.now()).toEqual(some(length))
    // Whoever makes it longer again finds zeros there.
    for (const { home, from } of [w.file].concat(w.others))
      expect(home.subarray(Math.max(0, length - from)).every((byte) => byte === 0)).toBe(true)
    w.file.free()

    const seen = twice(LONG, PART)
    await seen.contents.writeIf(PATH, seen.now(), some(length))
    expect(seen.now()).toEqual(some(length))
    seen.file.free()
  }
})

inRust(
  "a file with more pages between its mapped parts than one change takes away gets shorter",
  async () => {
    const from = PART + 1024 * 1024
    for (const isExpected of [false, true]) {
      const large = new Hand(false).with(makeWorld(false, 1024)).as(0)
      const w = twice(from + PART, from, large)
      await w.contents.write(PATH, some(from + PART))
      const change = (bytes: Uint8Array): Promise<void> =>
        isExpected
          ? w.contents.writeIf(PATH, some(from + PART), bytes)
          : w.contents.write(PATH, bytes)
      await change(some(5))
      expect(w.now()).toEqual(some(5))
      w.file.free()
    }
  },
)

inRust(
  "a file gets its old length back when longer contents have no room in a second mapped part",
  async () => {
    const w = twice(PAGE, PART)
    const old = w.now()
    w.beforeRaise = () => {
      if (w.file.h.look(PATH).size <= PART) return
      w.beforeRaise = () => {}
      w.crowd.fill()
    }
    expect(await errnoOf(w.contents.write(PATH, some(LONG + 5 * PART)))).toBe(Errno.ENOSPC)
    expect(w.now()).toEqual(old)
    w.file.free()
  },
)

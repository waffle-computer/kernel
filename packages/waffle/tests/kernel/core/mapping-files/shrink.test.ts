/** A file that gets shorter over several mapped parts. Others see its new length before the last step, so no call may begin again then. */
import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { EIO } from "../../../../core/control/errno.ts"
import { BLOCK } from "../../../../kernel/abi/calls.ts"
import { Access } from "../../../../kernel/abi/wire.ts"
import { AS_ITSELF } from "../../../../kernel/core/page.ts"
import { valueOf } from "../../../../kernel/core/reply.ts"
import { Answer, Step } from "../../../../kernel/core/shared-numbers.ts"
import { WatchesInRust } from "../../../../kernel/core/watches-in-rust.ts"
import { Change } from "../../../../kernel/tables/watches.ts"
import { Busy } from "../../../../kernel/shared-memory/calls.ts"
import { serveFiles } from "../../../../kernel/shared-memory/files/page.ts"
import { Steps } from "../../../../kernel/page/own/files/steps.ts"
import { PageStore } from "../../../../kernel/page/own/store.ts"
import { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { type RustCore } from "../../core.ts"
import { OpenFlag } from "../../../../kernel/tables/files.ts"
import { LockTaken } from "../../../../kernel/tables/lock.ts"
import { Head, STEP_PAGES } from "../../../../kernel/tables/store.ts"
import { Errno } from "../../../../vfs/errno.ts"
import { chooseForFile } from "../../scene.ts"
import { makeWorld } from "../../world.ts"
import { Core } from "../builds.ts"
import { CREATE, Volume } from "../disk-volume.ts"
import { File, PATH } from "../mapping-pages/file.ts"
import { OwnPage } from "../own-page.ts"
import { fillText, resize, writeAt } from "../programs.ts"
import { PageSide } from "./page-side.ts"
import {
  Crowd,
  evict,
  HOME,
  inTwoParts,
  PAGE,
  PART,
  Program,
  refuse,
  Shared,
  tick,
} from "./shared.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
/** `Resize` in `crates/kernel/abi/src/mappings.rs`. */
const Action = { Begin: 1, Continue: 2, Ready: 3, Abandon: 4 } as const
/** Of `Progress` in the same file: a shorter length is there, one in between or the last one. */
const Progress = { Shorter: 2, Published: 3 } as const
const LONG = 2 * PART
const some = (length: number): Uint8Array<ArrayBuffer> =>
  Uint8Array.from({ length }, (_, i) => 1 + (i % 250))
const isZero = (bytes: Uint8Array): boolean => bytes.every((byte) => byte === 0)
const sizeOf = (file: File): number => file.h.look(PATH).size

/**
 * Tells which steps `core` makes. `published` runs once, directly after others can see a shorter length. The core answers `asked` for
 * that then, because only a very long file has lengths in between.
 */
function watch(
  core: RustCore,
  published: () => void = () => {},
  asked: number = Progress.Published,
): number[] {
  const made: number[] = []
  let isFirst = true
  const { kernel } = core
  const { mapping_resize } = kernel as unknown as Record<string, (...words: number[]) => number>
  const watched = (caller: number, fd: number, action: number): number => {
    const answer = mapping_resize!(caller, fd, action)
    if (answer >= 0) made.push(action)
    if (answer < Progress.Shorter) return answer
    if (isFirst) published()
    isFirst = false
    return asked
  }
  Object.assign(core, { kernel: { ...kernel, mapping_resize: watched } })
  return made
}
/** What can stop the step after the new length, until the answer is called. */
const stops: Record<string, (first: File, second: File) => () => void> = {
  "the second part is in use": (_, second) => {
    second.busy(Busy.Take)
    return () => second.busy(Busy.Release)
  },
  "somebody has the lock": ({ h }) => {
    const { mutex } = h.other.kernel
    expect(mutex.tryTake()).toBe(true)
    return () => mutex.drop()
  },
}
/** A real page with its turns, and a file with two mapped parts. */
class Two extends Shared {
  readonly own = new OwnPage(this.file.h.world)
  readonly contents = new PageStore(this.own.files).contents
  readonly second: File

  constructor({ file, second } = inTwoParts()) {
    super(file)
    this.second = second
    this.others.push(second)
    serveFiles(this.own.core, this.buffers, () => this.publish)
  }
  /** All of the file, as long as it is in its parts. */
  now(): Uint8Array {
    const both = new Uint8Array(LONG)
    both.set(this.file.home)
    both.set(this.second.home, PART)
    return both.slice(0, sizeOf(this.file))
  }
  async handle(): Promise<number> {
    const { files, rust } = this.own
    const flags = OpenFlag.READ | OpenFlag.WRITE
    const handle = await files.patient(() => rust.sure(rust.open(PATH, flags, 0, AS_ITSELF)))
    expect(handle).toBeGreaterThan(0)
    return handle
  }
  free(): void {
    this.file.free()
    this.second.free()
  }
}
/** How many changes of the file the page has heard of since the last time. */
class News {
  private readonly watches: WatchesInRust
  constructor({ own }: Two) {
    this.watches = new WatchesInRust(own.core)
    expect(this.watches.open()).toBeGreaterThanOrEqual(0)
    expect(this.watches.add(PATH, Change.WRITTEN)).toBeGreaterThan(0)
  }
  get count(): number {
    const EVENT_BYTES = 16
    return (this.watches.take(new Uint8Array(1024)) ?? 0) / EVENT_BYTES
  }
}

for (const [why, stop] of Object.entries(stops)) {
  inRust(`a file has its expected new contents although ${why} after its new length`, async () => {
    for (const [length, answer] of [
      [10, Progress.Published],
      [0, Progress.Shorter],
      [PAGE + 1, Progress.Published],
      [10, Progress.Shorter],
    ] as const) {
      const two = new Two()
      const { file, second } = two
      const old = two.now()
      let stopped = 0
      const made = watch(
        two.own.core.needed,
        () => {
          stopped++
          const goOn = stop(file, second)
          setTimeout(goOn, 30)
        },
        answer,
      )
      await two.contents.writeIf(PATH, old, some(length))
      expect(stopped).toBe(1)
      expect(two.now()).toEqual(some(length))
      expect(isZero(second.home)).toBe(true)
      expect(made.filter((action) => action === Action.Begin)).toHaveLength(1)
      expect(made).not.toContain(Action.Abandon)
      two.free()
    }
  })

  inRust(`whoever watches a file hears once that it is shorter, although ${why}`, async () => {
    const two = new Two()
    const { files } = two.own
    const handle = await two.handle()
    const news = new News(two)
    let goOn: (() => void) | undefined
    watch(two.own.core.needed, () => (goOn = stop(two.file, two.second)))
    const cut = files.patient(() => files.truncate(handle, 5))
    while (!goOn) await Bun.sleep(1)
    await Bun.sleep(20)
    expect(sizeOf(two.file)).toBe(5)
    goOn()
    expect(await cut).toBe(0)
    expect(news.count).toBe(1)
    expect(news.count).toBe(0)
    two.free()
  })
}

inRust("the page cuts a very long mapped file with one call, over lengths in between", async () => {
  // A mapping begins at a whole page of the program.
  const pages = 2 * STEP_PAGES + PART / PAGE
  const h = new Hand(false).with(makeWorld(false, 2048)).as(0)
  const from = PART + pages * PAGE
  const two = new Two(inTwoParts(from + PART, from, h))
  const { file, own } = two
  for (let at = PART; at < from; at += PAGE)
    expect(writeAt(h, file.fd, at, fillText(h, "more"))).toBe(0)
  const { rust } = own
  const { truncate } = rust
  const cuts = new Set<number>()
  rust.truncate = (handle, bytes, seen) => {
    cuts.add(bytes)
    return truncate.call(rust, handle, bytes, seen)
  }
  const lengths: number[] = []
  const answers: number[] = []
  const core = own.core.needed
  const { kernel } = core
  const { mapping_resize } = kernel as unknown as Record<string, (...words: number[]) => number>
  const watched = (...words: number[]): number => {
    const answer = mapping_resize!(...words)
    if (answer >= 0) {
      answers.push(answer)
      lengths.push(sizeOf(file))
    }
    return answer
  }
  Object.assign(core, { kernel: { ...kernel, mapping_resize: watched } })
  await two.contents.write(PATH, some(10))
  expect(Array.from(cuts)).toEqual([10])
  expect(answers.filter((answer) => answer === Progress.Shorter)).toHaveLength(2)
  expect(answers).toContain(Progress.Published)
  expect(new Set(lengths).size).toBe(4)
  expect(sizeOf(file)).toBe(10)
  expect(file.home.subarray(0, 10)).toEqual(some(10))
  expect(isZero(file.home.subarray(10)) && isZero(two.second.home)).toBe(true)
  two.free()
})

inRust("what a program appends to the shorter file stays", async () => {
  const { file, second } = inTwoParts()
  const p = new PageSide(file)
  p.others.push(second)
  const program = new Program(file)
  const made = watch(p.page.needed, () => second.busy(Busy.Take))
  const cut = (): number => p.page.truncate(p.slot, p.fd, 0, AS_ITSELF)!
  expect(cut()).toBe(BLOCK)
  expect(sizeOf(file)).toBe(0)
  const added = some(100)
  second.busy(Busy.Release)
  expect(program.writeAt(0, added)).toBe(0)
  second.busy(Busy.Take)
  expect(cut()).toBe(BLOCK)
  second.busy(Busy.Release)
  expect(await p.turn(cut)).toBe(0)
  expect(sizeOf(file)).toBe(added.length)
  expect(file.home.subarray(0, added.length)).toEqual(added)
  expect(isZero(file.home.subarray(added.length))).toBe(true)
  expect(isZero(second.home)).toBe(true)
  expect(made.filter((action) => action === Action.Begin)).toHaveLength(1)
  file.free()
  second.free()
})

inRust("a page that has no bytes of mapped files doesn't say that one is shorter", () => {
  const { file, second } = inTwoParts()
  const p = new PageSide(file)
  const { page } = p
  const size = sizeOf(file)
  page.parts = undefined
  expect(() => page.truncate(p.slot, p.fd, 6, AS_ITSELF)).toThrow("needs a mapped file")
  expect(sizeOf(file)).toBe(size)
  second.free()
})

/** Cuts a file to `length`, while nobody can have its second part any more. `said` is what the core says of that length. */
function cutWithoutPart(length: number, said: number) {
  const { file, second } = inTwoParts()
  const p = new PageSide(file)
  p.others.push(second)
  const core = p.page.needed
  const made = watch(core, () => {}, said)
  let isThere = false
  const files = { core, parts: p.page.parts!.parts }
  refuse(files, second, () => !isThere && sizeOf(file) === length)
  const answer = p.page.truncate(p.slot, p.fd, length, AS_ITSELF)
  isThere = true
  return { p, second, answer, made }
}
inRust("the page has cut a file that has its length, also when it gets no other part", () => {
  const { p, second, answer, made } = cutWithoutPart(10, Progress.Published)
  const { file } = p
  expect(answer).toBe(0)
  expect(made.at(-1)).toBe(Action.Abandon)
  expect(sizeOf(file)).toBe(10)
  // The part still has old bytes, which show nowhere.
  expect(isZero(second.home)).toBe(false)
  expect(p.page.truncate(p.slot, p.fd, LONG, AS_ITSELF)).toBe(0)
  expect(isZero(file.home.subarray(10)) && isZero(second.home)).toBe(true)
  file.free()
  second.free()
})
inRust("a cut of the page fails when it can't get a part at a length in between", () => {
  const { p, second, answer, made } = cutWithoutPart(10, Progress.Shorter)
  expect(answer).toBe(-EIO)
  expect(made.at(-1)).toBe(Action.Abandon)
  p.file.free()
  second.free()
})

const ends: Record<string, (p: PageSide) => void> = {
  "its step is over": ({ page }) => page.over(),
  "the same step wants another length": ({ page, slot, fd }) => {
    expect(page.truncate(slot, fd, 5, AS_ITSELF)).toBe(0)
  },
  "the same step gives another file that length": (p) => {
    const path = "/open/other"
    const other = p.opened(path, Access.WRITE)
    expect(p.page.truncate(p.slot, other, 6, AS_ITSELF)).toBe(0)
    expect(p.file.h.look(path).size).toBe(6)
  },
}
for (const [why, end] of Object.entries(ends))
  inRust(`a shorter length that waits for its last step is given up when ${why}`, () => {
    const { file, second } = inTwoParts()
    const p = new PageSide(file)
    p.others.push(second)
    const made = watch(p.page.needed, () => second.busy(Busy.Take))
    expect(p.page.truncate(p.slot, p.fd, 6, AS_ITSELF)).toBe(BLOCK)
    expect(made).not.toContain(Action.Abandon)
    end(p)
    expect(made.filter((action) => action === Action.Abandon)).toHaveLength(1)
    second.busy(Busy.Release)
    const size = sizeOf(file)
    // What is left in the second part shows nowhere.
    expect(p.page.truncate(p.slot, p.fd, LONG, AS_ITSELF)).toBe(0)
    const now = new Uint8Array(LONG)
    now.set(file.home)
    now.set(second.home, PART)
    expect(now.subarray(0, size)).toEqual(new Uint8Array(size).fill(HOME))
    expect(isZero(now.subarray(size))).toBe(true)
    file.free()
    second.free()
  })

inRust("a gap that ends early is given up once the lock is free, a shorter length at once", () => {
  const { file, second } = inTwoParts()
  const p = new PageSide(file)
  p.others.push(second)
  const { h } = file
  const { mutex } = h.other.kernel
  const made = watch(p.page.needed, () => second.busy(Busy.Take))
  expect(p.page.truncate(p.slot, p.fd, PAGE, AS_ITSELF)).toBe(BLOCK)
  const free = h.head(Head.PAGES_LEFT)
  p.beforeGet = () => {
    p.beforeGet = () => {}
    expect(mutex.tryTake()).toBe(true)
  }
  expect(() => p.page.write(p.slot, p.fd, some(8), 3 * PAGE, AS_ITSELF)).toThrow(LockTaken)
  p.page.over()
  expect(h.head(Head.PAGES_LEFT)).toBeLessThan(free)
  // The shorter length is there and holds nothing, so only the pages for the gap wait for the lock.
  const givenUp = () => made.filter((action) => action === Action.Abandon).length
  expect(givenUp()).toBe(1)
  mutex.drop()
  expect(p.page.read(p.slot, p.fd, new Uint8Array(1), 0)).toBe(1)
  expect(givenUp()).toBe(2)
  expect(h.head(Head.PAGES_LEFT)).toBe(free)
  second.busy(Busy.Release)
  file.free()
  second.free()
})

inRust(
  "another call makes the file longer while a shorter length waits for its last step",
  async () => {
    const two = new Two()
    const { files } = two.own
    const [one, other] = [await two.handle(), await two.handle()]
    const made = watch(two.own.core.needed, () => two.second.busy(Busy.Take))
    const cut = files.patient(() => files.truncate(one, 5))
    while (sizeOf(two.file) !== 5) await Bun.sleep(1)
    // This needs only the first part, and comes first.
    const middle = PART - 3
    expect(await files.patient(() => files.truncate(other, middle))).toBe(0)
    expect(sizeOf(two.file)).toBe(middle)
    const grown = files.patient(() => files.truncate(other, LONG))
    await Bun.sleep(20)
    two.second.busy(Busy.Release)
    expect(await Promise.all([cut, grown])).toEqual([0, 0])
    expect(two.now().subarray(0, 5)).toEqual(new Uint8Array(5).fill(HOME))
    expect(sizeOf(two.file)).toBe(LONG)
    expect(isZero(two.now().subarray(5))).toBe(true)
    // Only the call that hadn't changed the file yet has begun again.
    expect(made.filter((action) => action === Action.Begin).length).toBeGreaterThanOrEqual(3)
    two.free()
  },
)

/** Two parts with a megabyte between them that nobody has mapped. */
function large(): Two {
  const h = new Hand(false).with(makeWorld(false, 2048)).as(0)
  const from = PART + 1024 * 1024
  return new Two(inTwoParts(from + PART, from, h))
}
function empty({ caller, calls, file, parts, by }: Program): void {
  expect(valueOf(calls.truncate(caller, file.fd, 0n, Step.WHOLE))).toBe(1)
  const resize = parts.resizeOf(caller, file.fd)!
  let answer = 1
  while (answer > 0) answer = parts.through(by, resize.step, true)
  expect(answer).toBe(Answer.DONE)
}
const meanwhile: Record<
  string,
  { readonly change: (program: Program) => void; readonly left: number }
> = {
  "makes the file empty": { change: empty, left: 0 },
  "appends a megabyte": {
    change({ file: { h, fd } }) {
      const { size } = h.look(PATH)
      for (let i = 0; i < 256; i++)
        expect(writeAt(h, fd, size + i * PAGE, fillText(h, "more"))).toBe(0)
    },
    left: 10,
  },
}
for (const [what, { change, left }] of Object.entries(meanwhile))
  inRust(`shorter contents while a program ${what}`, async () => {
    const two = large()
    const program = new Program(two.file)
    program.others.push(two.second)
    const { rust } = two.own
    const { write, truncate } = rust
    let isFirst = true
    rust.write = (...given) => {
      const count = write.apply(rust, given)
      if (isFirst && count === 10) {
        isFirst = false
        change(program)
      }
      return count
    }
    rust.truncate = (handle, bytes, seen) => {
      expect(bytes).toBeLessThan(sizeOf(two.file))
      return truncate.call(rust, handle, bytes, seen)
    }
    await two.contents.write(PATH, some(10))
    expect(isFirst).toBe(false)
    expect(sizeOf(two.file)).toBe(left)
    expect(two.file.home.subarray(0, left)).toEqual(some(left))
    two.free()
  })

const ADDED = 100
/** A program appends directly after each cut to `length`. Answers how many there have been. */
function appendAfterCuts(two: Two, length: number, most: number): () => number {
  const program = new Program(two.file)
  program.others.push(two.second)
  const { rust } = two.own
  const { truncate } = rust
  let cuts = 0
  rust.truncate = (handle, bytes, seen) => {
    const answer = truncate.call(rust, handle, bytes, seen)
    if (answer !== 0 || bytes !== length) return answer
    if (cuts++ < most) expect(program.writeAt(sizeOf(two.file), some(ADDED))).toBe(0)
    // Otherwise a call that never ends would say nothing.
    if (cuts > 5) throw new Error("the page cuts the file again and again")
    return answer
  }
  return () => cuts
}
for (const most of [1, Infinity]) {
  const when = most === 1 ? "the last cut" : "every such cut"
  inRust(`what a program appends after ${when} of shorter contents stays`, async () => {
    const two = new Two()
    const cuts = appendAfterCuts(two, 10, most)
    await two.contents.write(PATH, some(10))
    expect(cuts()).toBe(1)
    const now = two.now()
    expect(now.subarray(0, 10)).toEqual(some(10))
    expect(now.subarray(10)).toEqual(some(ADDED))
    two.free()
  })

  inRust(`what a program appends after ${when} that takes longer contents back stays`, async () => {
    const two = new Two(inTwoParts(PAGE, PART))
    const old = two.now()
    const crowd = new Crowd(two.file.h)
    two.beforeRaise = () => {
      if (sizeOf(two.file) <= PART) return
      two.beforeRaise = () => {}
      crowd.fill()
    }
    const cuts = appendAfterCuts(two, PAGE, most)
    const errno = await two.contents.write(PATH, some(LONG + 5 * PART)).then(
      () => 0,
      (error: { errno?: number }) => error.errno,
    )
    expect(errno).toBe(Errno.ENOSPC)
    expect(cuts()).toBe(1)
    const now = two.now()
    expect(now.subarray(0, PAGE)).toEqual(old)
    expect(now.subarray(PAGE)).toEqual(some(ADDED))
    two.free()
  })
}

inRust(
  "a shorter length whose next part has to be loaded keeps its turn and its steps",
  async () => {
    const volume = new Volume()
    const { h } = volume
    const fd = h.open(PATH, CREATE)
    const length = PART + 2 * PAGE + 4
    expect(resize(h, fd, 3 * PART)).toBe(0)
    for (const place of [PART, PART + 2 * PAGE])
      expect(writeAt(h, fd, place, fillText(h, "cold"))).toBe(0)
    expect(volume.disk.commit()).toBe(0)
    const file = new File(h, fd, PART, PART)
    const two = new Two({ file, second: new File(h, fd, PART, 2 * PART, 3 * PART) })
    const { files, core } = two.own
    const serve = async (isOver: () => boolean): Promise<void> => {
      while (!isOver()) {
        volume.disk.serveLoads()
        await tick()
      }
    }
    let handle = 0
    void two.handle().then((opened) => (handle = opened))
    await serve(() => handle !== 0)
    evict(volume)
    let atPublished = -1
    const made = watch(core.needed, () => (atPublished = made.length))
    const order: string[] = []
    const cut = files.patient(() => {
      const answer = files.truncate(handle, length)
      if (answer !== BLOCK) order.push("cut")
      return answer
    })
    await serve(() => atPublished >= 0)
    const other = files.patient(() => order.push("other"))
    await Bun.sleep(30)
    // The page still waits for the disk.
    expect(order).toEqual([])
    expect(sizeOf(file)).toBe(length)
    await serve(() => order.length === 2)
    expect(await cut).toBe(0)
    await other
    expect(order).toEqual(["cut", "other"])
    const after = made.slice(atPublished)
    expect(after.length).toBeGreaterThan(0)
    expect(after.every((action) => action === Action.Continue)).toBe(true)
    const cold = new TextEncoder().encode("cold")
    expect(file.home.subarray(0, 4)).toEqual(cold)
    expect(file.home.subarray(2 * PAGE, 2 * PAGE + 4)).toEqual(cold)
    expect(isZero(file.home.subarray(2 * PAGE + 4))).toBe(true)
    two.free()
  },
)

inRust(
  "a call that is cancelled while its shorter length is put aside gives up its steps",
  async () => {
    const two = new Two()
    const { files, core } = two.own
    const handle = await two.handle()
    const start = new AbortController()
    const steps = new Steps(files, start.signal)
    const made = watch(core.needed, () => two.second.busy(Busy.Take))
    const cut = steps.attempt(() => files.truncate(handle, 5)).catch((error: unknown) => error)
    while (sizeOf(two.file) !== 5) await tick()
    // Others come first, so the steps are put aside.
    expect(await files.patient(() => 1)).toBe(1)
    expect(made).not.toContain(Action.Abandon)
    const reason = new Error("nobody wants it")
    start.abort(reason)
    expect(await cut).toBe(reason)
    expect(made.at(-1)).toBe(Action.Abandon)
    const { length } = made
    expect(await files.patient(() => files.truncate(handle, 3))).toBe(0)
    expect(made).toHaveLength(length)
    expect(sizeOf(two.file)).toBe(3)
    two.second.busy(Busy.Release)
    two.free()
  },
)

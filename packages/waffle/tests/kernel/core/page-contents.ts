/**
 * What the page does with an open file in Rust: it copies the bytes itself, straight from the stage or into the pages of a long
 * write. In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/page-contents.ts [CASE...]`, with `SEED`
 * for other sizes and places.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { Access, Open, Whence } from "../../../kernel/abi/wire.ts"
import { Making } from "../../../kernel/core/making.ts"
import { ActsAs } from "../../../kernel/core/shared-numbers.ts"
import { DIRECT_PAGES, Head } from "../../../kernel/tables/store.ts"
import { Errno, F } from "../../../kernel/tables/layout.ts"
import { FileType, OpenFlag, type Stat as StoreStat } from "../../../kernel/tables/files.ts"
import { NO_PROGRAM } from "../../../kernel/worker/task/unfinished.ts"
import {
  answering,
  AT_CWD,
  keepInMemory,
  makeWorld,
  newWorker,
  OTHER,
  type World,
} from "../world.ts"
import { coreFile } from "./files.ts"
import { ColdFile } from "./cold-file.ts"
import { answerAll, type Cases, type Findings, fileRow, runCases } from "./findings.ts"
import { standsFor } from "./image.ts"
import { leaveNote } from "./page-terminals.ts"
import { clockOf, queueClose } from "./queued-close.ts"
import { OwnPage } from "./own-page.ts"
import { allocate, close, mkdir, newMemfd, open } from "./programs.ts"
import { Dice } from "./dice.ts"
import { chooseCore } from "./version.ts"

const PAGE = 4096
/** Its place among `USERS`. */
const ROOT = 0
const NAME = "/open/contents"
/** Around the ends of a page and of the stage, and as much as the page writes at once. */
const SIZES = [0, 1, 100, PAGE - 1, PAGE, PAGE + 1, 8191, 8192, 8193, 20_000, 65_536, 262_144]
const [ROUNDS, MOST_AT] = [600, 300_000] as const
/** With so many pages one change can take 256 KiB. */
const PAGES = 2048
/** As many bytes as one change takes at most: with so few pages it is a sixteenth of them. */
const LONGEST = (PAGES / 16) * PAGE
/** Enough for what the page writes from the stage, and too few for a write of 20,000 bytes at once. */
const FEW = 3
const [OLD, NEW, THEIRS] = [0x4f, 0x4e, 0x54] as const
/** Where somebody else writes a byte. */
const PLACE = 5
const RW = OpenFlag.CREAT | OpenFlag.READ | OpenFlag.WRITE
const ENTRIES = 300
/** Soon taken, each by a directory. */
const FEW_ROWS = 1024

/** Between two steps of a call something happens, which only the build for tests lets us do. */
const COMPETING =
  "a write retries when another Worker frees the file or takes the lock between steps"
const NEEDS_STEPS = new Set([
  COMPETING,
  "what somebody else writes comes before all of a write or after it",
  "a call that finds the lock taken is made again, and leaves nothing behind",
])

const bytesOf = (byte: number, length: number): Uint8Array => new Uint8Array(length).fill(byte)
const isSame = (one: Uint8Array, other: Uint8Array): boolean => Buffer.compare(one, other) === 0
const isDone = (count: number | undefined): count is number => count !== undefined && count >= 0

/** The page with an open file. */
class OpenFile {
  readonly page: OwnPage
  readonly handle: number
  /** For a look that nobody comes between. */
  private readonly looks: OwnPage
  constructor(
    private readonly f: Findings,
    private readonly world: World,
    step?: () => void,
    private readonly name = NAME,
  ) {
    this.page = new OwnPage(world, step)
    this.looks = step ? new OwnPage(world) : this.page
    this.handle = this.page.rust.open(name, RW, 0o644, { acts: ActsAs.Itself })!
    f.isTrue(`it is open: ${this.handle}`, this.handle > 0)
  }
  /** All bytes go in, however many calls that takes. Answers how many. */
  write(from: Uint8Array, at: number): number {
    let calls = 0
    for (let done = 0; done < from.length || calls === 0; calls++) {
      const count = this.page.rust.write(this.handle, from.subarray(done), at + done)
      if (!isDone(count) || (count === 0 && from.length > 0)) {
        this.f.equal(`a write of ${from.length} bytes at ${at}, after ${done}`, count, "a count")
        return calls
      }
      done += count
    }
    return calls
  }
  /** What is there, as one read says it. */
  read(at: number, length: number): Uint8Array {
    const into = new Uint8Array(length)
    const count = this.page.rust.read(this.handle, into, at)
    this.f.isTrue(`a read of ${length} bytes at ${at}: ${count}`, isDone(count))
    return into.subarray(0, count)
  }
  /** All of it, as a program finds it. */
  contents(): Uint8Array {
    return this.world.root.read(this.name)
  }
  look(): StoreStat {
    return this.looks.factsOf(this.name)
  }
  get size(): number {
    return this.look().size
  }
}
const worldWith = (pages = PAGES): Hand => new Hand(false).with(makeWorld(false, pages))
/** Another Worker on the same tables. */
const otherOn = ({ world: { kernel, at, tasks } }: Hand): World =>
  newWorker(kernel.memory, at, OTHER, tasks)

/** Another file, which takes the pages that are free. */
class Filler {
  private readonly fd: number
  private bytes = 0
  constructor(
    private readonly f: Findings,
    private readonly h: Hand,
  ) {
    this.fd = h.open("/open/filler", { flags: Open.CREAT, write: true })
  }
  fill(): void {
    const { task, world } = this.h.as(ROOT)
    while (world.by.write(task, this.fd, bytesOf(1, PAGE)) === PAGE) this.bytes += PAGE
  }
  /** Takes all but so many. */
  leaves(pages: number): void {
    this.fill()
    const { task, world } = this.h.as(ROOT)
    const cut = world.by.truncate(task, this.fd, this.bytes - pages * PAGE)
    this.f.equal("a few pages come free", cut, 0)
  }
}

/** A program writes one byte there. */
function writesOne(f: Findings, { by, tasks }: World, byte: number, place: number): void {
  const [root] = tasks
  const fd = by.open(root!, AT_CWD, NAME, true, 0, Access.WRITE, 0, 0)
  f.equal("the place", by.seek(root!, fd, place, Whence.SET), place)
  f.equal("another write", by.write(root!, fd, Uint8Array.of(byte)), 1)
  f.equal("its close", by.close(root!, fd), 0)
}

/** What came of a call. Without an answer the lock was taken. */
interface Outcome {
  readonly h: Hand
  readonly file: OpenFile
  readonly answer: number | undefined
  readonly other: World
  /** Whether somebody else did something in the middle of it. */
  readonly isDisturbed: boolean
}
interface Try {
  readonly prepare?: () => Hand
  readonly before: (file: OpenFile, h: Hand) => void
  readonly disturb: (other: World) => void
  readonly call: (file: OpenFile) => number | undefined
  readonly check: (outcome: Outcome) => void
}
/** Makes a call with somebody else in front of one step after the other, as long as there is one. Answers how many there are. */
function atEachStep(
  f: Findings,
  { prepare = worldWith, before, disturb, call, check }: Try,
): number {
  for (let steps = 0; ; steps++) {
    const h = prepare()
    const other = otherOn(h)
    let left = Infinity
    const file = new OpenFile(f, h.world, () => {
      // Whoever has the lock lets nobody in.
      if (h.world.lockHolder !== 0 || left-- > 0) return
      left = Infinity
      disturb(other)
    })
    before(file, h)
    left = steps
    const answer = untilTaken(f, () => call(file))
    const isDisturbed = left === Infinity
    left = Infinity
    check({ h, file, answer, other, isDisturbed })
    f.isWhole(h)
    if (!isDisturbed) return steps
  }
}
function untilTaken(f: Findings, call: () => number | undefined): number | undefined {
  try {
    return call()
  } catch (error) {
    f.equal("what it throws", (error as Error).constructor.name, "LockTaken")
    return undefined
  }
}

function mounted(limit: number): Hand {
  const h = new Hand(true).with(makeWorld(true, PAGES))
  h.world.root.mount("/open", limit)
  return h
}

/** The failed creation is gone, but its pages still count until somebody finishes the last close. */
function leaveClosed(f: Findings, page: OwnPage, pages: number): void {
  const { rust } = page
  const gone = "/open/gone"
  const acts = ActsAs.Itself
  const handle = rust.open(gone, RW, 0o644, { acts })!
  f.isTrue("opened the temporary file", handle > 0)
  const bytes = bytesOf(OLD, pages * PAGE)
  for (let offset = 0; offset < bytes.length; offset += LONGEST) {
    const part = bytes.subarray(offset, offset + LONGEST)
    f.equal("fill the volume", rust.write(handle, part, offset), part.length)
  }
  f.equal("over budget", rust.write(handle, bytesOf(OLD, 1), bytes.length), -Errno.NOSPC)
  f.equal("remove the failed creation", rust.unlink(gone, { acts }), 0)
  f.equal("still open", rust.write(handle, bytesOf(NEW, 1), bytes.length), -Errno.NOSPC)
  queueClose(page, handle)
}

/** Try every unlocked step, including the release after rolling the write back. */
function compete(f: Findings, pages: number, takeLock: boolean): void {
  const bytes = bytesOf(NEW, pages * PAGE)
  const write = ({ page, handle }: OpenFile) => page.rust.write(handle, bytes, 0)
  let interrupted = 0
  const steps = atEachStep(f, {
    prepare: () => mounted(pages),
    before: (file) => leaveClosed(f, file.page, pages),
    disturb({ kernel }) {
      if (takeLock) return kernel.mutex.take()
      kernel.core!.reap()
    },
    call: write,
    check({ file, answer, other, isDisturbed }) {
      const held = takeLock && isDisturbed
      if (held) other.kernel.mutex.drop()
      if (held && answer === undefined) interrupted++
      const count = held && answer === undefined ? write(file) : answer
      f.equal("bytes written", count, bytes.length)
      f.isTrue("contents after the write", isSame(file.contents(), bytes))
    },
  })
  f.isTrue("another Worker ran", steps > 0)
  if (takeLock) f.isTrue("the page had to retry", interrupted > 0)
}

const cases: Cases = {
  "a long write and a deferred fill reclaim the last cache pages without a disk Worker"(f) {
    for (const fill of [false, true]) {
      const h = worldWith(256)
      const { world } = h
      const path = "/open/later"
      const bytes = bytesOf(NEW, 5 * PAGE)
      const source = standsFor(0)
      world.make([{ kind: Making.LATER, path, mode: 0o666, size: bytes.length, source }])
      const file = new OpenFile(f, world)
      const { page, handle } = file
      const row = fileRow(h, path)
      const step = { row, file: page.files.identityOf(row), program: NO_PROGRAM, first: 0 }
      const gone = new OpenFile(f, world, undefined, "/open/gone")
      gone.write(bytesOf(OLD, 20 * PAGE), 0)
      new Filler(f, h).fill()
      f.equal("the cache is full", h.head(Head.PAGES_LEFT), 0)
      f.equal("unlink", gone.page.rust.unlink("/open/gone", { acts: ActsAs.Itself }), 0)
      queueClose(gone.page, gone.handle)
      if (fill) f.equal("fill", page.rust.fill(step, { source, bytes }), 0)
      else f.equal("write", page.rust.write(handle, bytes, 0), bytes.length)
      f.equal("nothing left to free", h.head(Head.DYING), 0)
      f.isTrue("all bytes arrived", isSame(world.root.read(fill ? path : NAME), bytes))
      f.isWhole(h)
    }
  },
  "allocation reclaims the closed file before refusing a full memory volume"(f) {
    const pages = 5
    const size = pages * PAGE
    const h = mounted(pages)
    const page = new OwnPage(h.world)
    const fd = open(h, NAME, Open.CREAT)
    f.isTrue("open the allocation target", fd >= 0)
    leaveClosed(f, page, pages)
    f.equal("allocate the reclaimed pages", allocate(h, fd, 0, size), 0)
    f.equal("the file grew", h.look(NAME).size, size)
    f.equal("the last close finished", h.head(Head.DYING), 0)
    f.equal("the mount is full again", allocate(h, fd, size, 1), Errno.NOSPC)
    f.equal("no extra growth", h.look(NAME).size, size)
    f.equal("close", close(h, fd), 0)
    f.isWhole(h)
  },
  "a memfd takes the row of a closed file before it says that there is none"(f) {
    const h = new Hand(false).with(makeWorld(false, PAGES, undefined, FEW_ROWS))
    const gone = new OpenFile(f, h.world, undefined, "/open/gone")
    const removed = gone.page.rust.unlink("/open/gone", { acts: ActsAs.Itself })
    f.equal("remove the file", removed, 0)
    let made = 0
    while (mkdir(h, `/open/${made}`) === 0) made++
    f.isTrue(`all rows are taken, after ${made} directories`, made > 0)
    f.equal("no row for a memfd", newMemfd(h), -Errno.NOSPC)
    queueClose(gone.page, gone.handle)
    const fd = newMemfd(h)
    f.isTrue(`it takes the last one: ${fd}`, fd >= 0)
    f.equal("the last close finished", h.head(Head.DYING), 0)
    f.equal("close", close(h, fd), 0)
    f.isWhole(h)
  },
  [COMPETING](f) {
    for (const pages of [1, 5]) {
      compete(f, pages, false)
      compete(f, pages, true)
    }
  },
  "a write sees the queued file before rollback releases the lock"(f) {
    for (const pages of [1, 5]) {
      const h = mounted(pages)
      const file = new OpenFile(f, h.world)
      leaveClosed(f, file.page, pages)
      // Both builds serve a terminal note on unlock, which also frees closed files.
      // Leave it at the write's clock read, after any pages for a long write were taken.
      const clock = clockOf(file.page)
      clock.beforeTime = () => {
        clock.beforeTime = undefined
        leaveNote(h.world.kernel, 0)
      }
      const bytes = bytesOf(NEW, pages * PAGE)
      f.equal("the write", file.page.rust.write(file.handle, bytes, 0), bytes.length)
      f.isTrue("the note was left", clock.beforeTime === undefined)
      f.isTrue("contents after cleanup", isSame(file.contents(), bytes))
      f.isWhole(h)
    }
  },
  "a deferred fill uses the room left by a close that lost the lock to the disk"(f) {
    const path = "/open/later"
    for (const [pages, needsCleanup] of [
      [1, true],
      [5, true],
      [5, false],
    ] as const) {
      const h = mounted(pages)
      const source = standsFor(0)
      const bytes = bytesOf(NEW, pages * PAGE)
      h.world.make([{ kind: Making.LATER, path, mode: 0o666, size: bytes.length, source }])
      const page = new OwnPage(h.world)
      const row = fileRow(h, path)
      const step = { row, file: page.files.identityOf(row), program: NO_PROGRAM, first: 0 }
      if (needsCleanup) leaveClosed(f, page, pages)
      const clock = clockOf(page)
      let reads = 0
      clock.beforeTime = () => reads++
      f.equal("the first fill finishes", page.rust.fill(step, { source, bytes }), 0)
      clock.beforeTime = undefined
      if (!needsCleanup) f.equal("no clock read for a fill that fits", reads, 0)
      const { aux } = page.factsOf(path)
      f.equal("the source is gone", aux, 0)
      if (aux === 0) f.isTrue("contents after the fill", isSame(h.world.root.read(path), bytes))
      f.isWhole(h)
    }
  },
  "a write uses the room left by a close that lost the lock to the disk"(f) {
    // A short write, a long write, and a deletion that needs two cleanup steps and a map.
    for (const [pages, limit, shared] of [
      [1, 1, false],
      [5, 5, false],
      [300, 301, false],
      [1, 1, true],
      [5, 5, true],
    ] as const) {
      const h = mounted(limit)
      // With no saved workspace, two mounts and the root share the budget.
      if (shared) {
        h.world.root.mount("/list", limit)
        keepInMemory(h.world, limit)
      }
      const file = new OpenFile(f, h.world, undefined, shared ? "/list/next" : NAME)
      leaveClosed(f, file.page, pages)
      const { rust } = file.page
      const next = bytesOf(NEW, pages * PAGE)
      file.write(next, 0)
      f.isTrue("the new contents", isSame(file.contents(), next))
      f.equal("no extra room", rust.write(file.handle, bytesOf(NEW, 1), next.length), -Errno.NOSPC)
      f.isWhole(h)
    }
  },
  "writes, reads and cuts by chance are as with a plain array"(f) {
    const dice = new Dice(Number(process.env.SEED ?? 1))
    const h = worldWith()
    const file = new OpenFile(f, h.world)
    let want = new Uint8Array(0)
    const grownTo = (size: number): Uint8Array<ArrayBuffer> => {
      const bytes = new Uint8Array(size)
      bytes.set(want.subarray(0, size))
      return bytes
    }
    for (let round = 0; round < ROUNDS && f.wrong.length === 0; round++) {
      const [size, at] = [dice.of(SIZES), dice.of([0, dice.of(SIZES), dice.below(MOST_AT)])]
      const kind = dice.below(4)
      if (kind < 2 && size > 0) {
        const bytes = new Uint8Array(size).map(() => dice.below(256))
        f.equal(`calls for ${size} bytes`, file.write(bytes, at), 1)
        want = grownTo(Math.max(want.length, at + size))
        want.set(bytes, at)
      } else if (kind === 2) {
        f.equal(`a cut to ${at}`, file.page.rust.truncate(file.handle, at), 0)
        want = grownTo(at)
      }
      const part = want.subarray(at, at + size)
      f.isTrue(`round ${round}: ${size} bytes at ${at}`, isSame(file.read(at, size), part))
      f.isTrue(`round ${round}: what a program finds`, isSame(file.contents(), want))
    }
    f.equal("close", file.page.rust.close(file.handle), 0)
    f.isWhole(h)
  },
  "what somebody else writes comes before all of a write or after it"(f) {
    for (const size of [100, 8193, 262_144]) {
      const said = { before: 0, after: 0 }
      const steps = atEachStep(f, {
        before: (file) => void file.write(bytesOf(OLD, size), 0),
        disturb: (other) => writesOne(f, other, THEIRS, PLACE),
        call: (file) => file.page.rust.write(file.handle, bytesOf(NEW, size), 0, file.look()),
        check({ file, answer, isDisturbed }) {
          const isBefore = answer === -Errno.AGAIN
          if (!isBefore) f.equal("the write", answer, size)
          said[isBefore ? "before" : "after"]++
          const want = bytesOf(isBefore ? OLD : NEW, size)
          if (isDisturbed) want[PLACE] = THEIRS
          f.isTrue(`a mix of ${size} bytes`, isSame(file.contents(), want))
        },
      })
      console.log(
        `   ${size} bytes: ${steps} steps, ${said.before} before the write and ${said.after} after it`,
      )
      f.isTrue(`${size} bytes: nobody came before the write`, said.before > 0)
    }
  },
  "a cut is made only while the file is still as the page saw it"(f) {
    const h = worldWith()
    const file = new OpenFile(f, h.world)
    const { rust } = file.page
    file.write(bytesOf(OLD, 100), 0)
    const seen = file.look()
    writesOne(f, otherOn(h), THEIRS, PLACE)
    f.equal("as it was before", rust.truncate(file.handle, 1, seen), -Errno.AGAIN)
    f.equal("its size", file.size, 100)
    f.equal("as it is now", rust.truncate(file.handle, 1, file.look()), 0)
    f.equal("its new size", file.size, 1)
    f.isWhole(h)
  },
  "a write of more than one change can take puts in what fits"(f) {
    const h = worldWith()
    const file = new OpenFile(f, h.world)
    const more = new OpenFile(f, h.world, undefined, "/open/more")
    more.write(bytesOf(OLD, 2 * PAGE), 0)
    const from = new Uint8Array(LONGEST + 2 * PAGE).map((_, at) => at % 251)
    f.equal("how much", file.page.rust.write(file.handle, from, 0), LONGEST)
    f.isTrue("its bytes", isSame(file.contents(), from.subarray(0, LONGEST)))
    f.isTrue("the other file", isSame(more.contents(), bytesOf(OLD, 2 * PAGE)))
    f.isWhole(h)
  },
  "a call that finds the lock taken is made again, and leaves nothing behind"(f) {
    const size = 262_144
    const cut = bytesOf(OLD, 1)
    const written = bytesOf(OLD, 3 * size).fill(NEW, 0, size)
    const calls = [
      {
        name: "a write",
        call: ({ page, handle }: OpenFile) => page.rust.write(handle, bytesOf(NEW, size), 0),
        done: size,
        want: written,
      },
      {
        name: "a cut",
        call: ({ page, handle }: OpenFile) => page.rust.truncate(handle, 1),
        done: 0,
        want: cut,
      },
    ]
    for (const { name, call, done, want } of calls) {
      let taken = 0
      const steps = atEachStep(f, {
        before: (file) => void file.write(bytesOf(OLD, 3 * size), 0),
        disturb: ({ kernel }) => kernel.mutex.take(),
        call,
        check({ h, file, answer, other, isDisturbed }) {
          if (answer === undefined) taken++
          if (isDisturbed) other.kernel.mutex.drop()
          f.equal(name, answer ?? call(file), done)
          f.isTrue(`${name}: other bytes`, isSame(file.contents(), want))
          const left = h.head(Head.PAGES_LEFT)
          file.write(want, 0)
          f.equal(`${name}: pages that are gone`, left - h.head(Head.PAGES_LEFT), 0)
        },
      })
      console.log(`   ${name}: ${steps} steps, ${taken} times the lock was taken`)
      f.isTrue(`${name}: nobody had the lock`, taken > 0)
    }
  },
  "with few pages left a write goes in parts, and says when nothing is left"(f) {
    const h = worldWith(256)
    const file = new OpenFile(f, h.world)
    file.write(bytesOf(OLD, 20_000), 0)
    const filler = new Filler(f, h)
    filler.leaves(FEW)
    // A part leaves some for the map of the file, but one page goes in any case.
    const first = file.page.rust.write(file.handle, bytesOf(NEW, 20_000), 0)
    f.equal("the first part", first, PAGE)
    file.write(bytesOf(NEW, 20_000), 0)
    f.isTrue("the new bytes", isSame(file.contents(), bytesOf(NEW, 20_000)))
    filler.fill()
    const more = file.page.rust.write(file.handle, bytesOf(NEW, 20_000), 100_000)
    f.equal("a write that needs more", more, -Errno.NOSPC)
    f.equal("the size after it", file.size, 20_000)
    f.isWhole(h)
  },
  "the last free pages go to the map of a file too"(f) {
    const h = worldWith(256)
    const file = new OpenFile(f, h.world)
    file.write(bytesOf(OLD, DIRECT_PAGES * PAGE), 0)
    const { rust } = file.page
    new Filler(f, h).leaves(FEW)
    const free = h.head(Head.PAGES_LEFT)
    const bytes = bytesOf(NEW, 20_000)
    let done = 0
    const next = (): number | undefined =>
      rust.write(file.handle, bytes.subarray(done), DIRECT_PAGES * PAGE + done)
    let count = next()
    for (; isDone(count) && count > 0; count = next()) done += count
    f.equal("the end of it", count, -Errno.NOSPC)
    f.equal("all but the page of the map", done, (free - 1) * PAGE)
    f.equal("the size", file.size, DIRECT_PAGES * PAGE + done)
    f.equal("pages that are still free", h.head(Head.PAGES_LEFT), 0)
    f.isWhole(h)
  },
  // It puts new contents in place of old ones with one write, so what was there has to stay when that fails.
  "a write of the page that doesn't fit leaves the file as it was"(f) {
    for (const [pages, length] of [
      [1, 2 * PAGE],
      [2, 20_000],
    ] as const) {
      const h = worldWith()
      const limit = pages + 1
      h.world.root.mount("/open", limit)
      const file = new OpenFile(f, h.world)
      const old = bytesOf(OLD, pages * PAGE)
      file.write(old, 0)
      const what = `${length} bytes over ${pages} pages`
      f.equal(what, file.page.rust.write(file.handle, bytesOf(NEW, length), 100), -Errno.NOSPC)
      f.isTrue(`${what}: the old contents`, isSame(file.contents(), old))
      file.write(bytesOf(NEW, limit * PAGE), 0)
      f.isTrue(`${what}: what fits`, isSame(file.contents(), bytesOf(NEW, limit * PAGE)))
      f.isWhole(h)
    }
  },
  "a read stops before a page that only the disk has, and goes on when it is there"(f) {
    const h = worldWith()
    const file = new OpenFile(f, h.world)
    const bytes = new Uint8Array(10 * PAGE).map((_, at) => at % 251)
    file.write(bytes, 0)
    const cold = new ColdFile(h, NAME, 4)
    const { rust } = file.page
    const into = new Uint8Array(bytes.length)
    f.equal("the first read", rust.read(file.handle, into, 0), 4 * PAGE)
    f.equal("the next one", rust.read(file.handle, into.subarray(4 * PAGE), 4 * PAGE), BLOCK)
    answerAll(h)
    cold.answer()
    f.equal("once it is there", rust.read(file.handle, into.subarray(4 * PAGE), 4 * PAGE), 6 * PAGE)
    f.isTrue("the bytes", isSame(into, bytes))
    f.isWhole(h)
  },
  // Two pages that push each other out of memory. The page makes its call from the start again each time.
  "a read takes the page that has left before it waits for the next one again"(f) {
    const h = worldWith()
    const file = new OpenFile(f, h.world)
    const bytes = new Uint8Array(2 * PAGE).map((_, at) => at % 251)
    file.write(bytes, 0)
    const [first, second] = [new ColdFile(h, NAME, 0), new ColdFile(h, NAME, 1)]
    const { rust } = file.page
    const into = new Uint8Array(bytes.length)
    f.equal("the first read", rust.read(file.handle, into, 0), BLOCK)
    answerAll(h)
    first.comeBack()
    f.equal("the second one is only on disk", rust.read(file.handle, into, 0), BLOCK)
    answerAll(h)
    first.leave()
    second.comeBack()
    f.equal("the first one has left", rust.read(file.handle, into, 0), BLOCK)
    answerAll(h)
    second.leave()
    first.comeBack()
    f.equal("once that is there again", rust.read(file.handle, into, 0), PAGE)
    f.equal("the next one", rust.read(file.handle, into.subarray(PAGE), PAGE), BLOCK)
    answerAll(h)
    first.leave()
    second.comeBack()
    f.equal("once that is there too", rust.read(file.handle, into.subarray(PAGE), PAGE), PAGE)
    rust.over()
    first.comeBack()
    f.isTrue("the bytes", isSame(into, bytes))
    f.isWhole(h)
  },
  "a page overwrite can continue when both ends displace each other"(f) {
    const h = worldWith(64)
    const file = new OpenFile(f, h.world)
    const { rust } = file.page
    // Four pages fit in a short step. Starting inside one brings a fifth into play.
    const bytes = bytesOf(NEW, 4 * PAGE)
    const at = 100
    const expected = bytesOf(OLD, 5 * PAGE)
    file.write(expected, 0)
    const first = new ColdFile(h, NAME)
    const last = new ColdFile(h, NAME, 4)
    const write = () => rust.write(file.handle, bytes, at)
    f.equal("wait for the first page", write(), BLOCK)
    first.comeBack()
    answerAll(h)
    f.equal("wait for the last page", write(), BLOCK)
    first.leave()
    last.comeBack()
    answerAll(h)
    f.equal("bring the first page back alone", write(), BLOCK)
    last.leave()
    first.comeBack()
    answerAll(h)
    const done = write()
    last.comeBack()
    rust.over()
    f.isTrue(`the page can make progress: ${done}`, isDone(done) && done > 0)
    if (!isDone(done)) return
    file.write(bytes.subarray(done), at + done)
    expected.set(bytes, at)
    f.isTrue("the overwrite and both untouched ends", isSame(file.contents(), expected))
    f.isWhole(h)
  },
  "what the disk could not bring is asked for again by the next read"(f) {
    const h = worldWith()
    const file = new OpenFile(f, h.world)
    file.write(bytesOf(OLD, PAGE), 0)
    const cold = new ColdFile(h, NAME)
    const { rust } = file.page
    /** One that need not wait is a step of the page, which is over then. */
    const read = (): number | undefined => {
      const count = rust.read(file.handle, new Uint8Array(PAGE), 0)
      if (count !== BLOCK) rust.over()
      return count
    }
    f.equal("the first read", read(), BLOCK)
    answerAll(h, -Errno.IO)
    f.equal("the disk could not", read(), -Errno.IO)
    f.equal("another read", read(), BLOCK)
    answerAll(h)
    cold.answer()
    f.equal("once it is there", read(), PAGE)
    f.isWhole(h)
  },
  "the names in a directory are those that a program finds"(f) {
    const h = worldWith()
    const { by, root } = h.world
    const { task } = h.as(ROOT)
    const dice = new Dice(Number(process.env.SEED ?? 1))
    root.mkdir("/open/list")
    root.mkfifo("/open/list/pipe", 0o644)
    for (let i = 0; i < ENTRIES; i++) {
      const name = `/open/list/${i}${String.fromCharCode(48 + dice.below(208)).repeat(dice.of([0, 1, 40, 200]))}`
      if (i % 3 === 0) by.symlink(task, "x", AT_CWD, name)
      else by.mkdir(task, AT_CWD, name, 0o755)
    }
    const { page } = new OpenFile(f, h.world)
    for (const name of ["/open/list", "/open", "/"]) {
      const flags = OpenFlag.READ | OpenFlag.DIRECTORY
      const handle = page.rust.open(name, flags, 0, { acts: ActsAs.Itself })!
      const got: string[] = []
      const part = (after: number): number =>
        page.rust.readdir(handle, after, (...entry) => got.push(entry.slice(0, 3).join()) > 0)!
      let next = part(0)
      while (next > 0) next = part(next)
      f.equal(`${name}: the list`, next, 0)
      const fd = h.open(name)
      const listed = by.list(task, fd)
      by.close(task, fd)
      const want =
        typeof listed === "number"
          ? []
          : // Programs hear of no type for a FIFO.
            listed.map((each) => [each.name, each.ino, each.type || FileType.FIFO].join())
      const at = want.findIndex((entry, index) => entry !== got[index])
      f.equal(`${name}: entry ${at}`, got[at], want[at])
      f.equal(`${name}: how many`, got.length, want.length)
      f.equal(`${name}: close`, page.rust.close(handle), 0)
    }
    f.isWhole(h)
  },
  "what a link says, also from a directory that is open"(f) {
    const h = worldWith()
    const { by, root } = h.world
    const { task } = h.as(ROOT)
    root.mkdir("/open/links")
    const texts = ["a", "/open/a", "é\u00ff", "x".repeat(255), "y/".repeat(2000)]
    texts.forEach((text, i) => by.symlink(task, text, AT_CWD, `/open/links/${i}`))
    const { page } = new OpenFile(f, h.world)
    const from = h.world.rowOf("/open/links")
    const wanted: readonly (readonly [string, string | number])[] = texts
      // The page has one character for each byte.
      .map((text, i): readonly [string, string | number] => [
        `${i}`,
        Buffer.from(text).toString("latin1"),
      ])
      .concat([
        ["none", -Errno.NOENT],
        [".", -Errno.INVAL],
      ])
    for (const [name, want] of wanted) {
      f.equal(`from there, ${name}`, page.rust.readlink(name, from), want)
      f.equal(`from the root, ${name}`, page.rust.readlink(`/open/links/${name}`), want)
    }
    f.isWhole(h)
  },
  "the page does nothing with the open file of a program"(f) {
    const h = worldWith()
    const { kernel, root } = h.world
    const { rust, files } = new OwnPage(h.world)
    const old = bytesOf(OLD, 100)
    root.put(NAME, old)
    const fd = h.as(ROOT).open(NAME, { write: true })
    f.isTrue(`a program has it open: ${fd}`, fd >= 0)
    const handle = kernel.fileWord(kernel.file(h.task.slot, fd), F.Target)
    f.equal("its handle is of this file", files.inoOf(handle), h.world.rowOf(NAME))
    f.equal("a write", rust.write(handle, bytesOf(1, 9000), 0), undefined)
    f.equal("a read", rust.read(handle, bytesOf(1, 10), 0), undefined)
    f.equal("a cut", rust.truncate(handle, 0), undefined)
    f.equal(
      "a list",
      rust.readdir(handle, 0, () => true),
      undefined,
    )
    f.equal("a close", rust.close(handle), undefined)
    f.equal("a close by the page's files", files.close(handle), -Errno.BADF)
    f.equal("the handle afterwards", files.inoOf(handle), h.world.rowOf(NAME))
    f.isTrue("the contents afterwards", isSame(root.read(NAME), old))
    f.equal("the program's close", h.world.by.close(h.task, fd), 0)
    f.equal("the handle after that", files.inoOf(handle), -Errno.BADF)
    f.isWhole(h)
  },
}

await chooseCore(process.env.LAB_CORE, coreFile)
await runCases(cases, (name) => NEEDS_STEPS.has(name) && !answering.isStepped)

/**
 * What the page brings into files that wait for it: it keeps such a file by its row, and a Worker or the page itself puts the contents
 * in. Both wait for the disk when there is little room. In a process of its own:
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/page-brings.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import {
  Waiter,
  NO_PROGRAM,
  NO_THREAD,
  Unfinished,
} from "../../../kernel/worker/task/unfinished.ts"
import { fillWaiting } from "../../../kernel/late/filled.ts"
import { Durable, Head, LoadField, LoadState } from "../../../kernel/tables/store.ts"
import { Errno, MAX_FDS, PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { FIRST_PROCESS_LOAD } from "../../../kernel/tables/memory.ts"
import { formatFiles } from "../core.ts"
import { newStat, OpenFlag, ROOT_INO } from "../../../kernel/tables/files.ts"
import { NearDisk } from "../late/near-disk.ts"
import { newWorker, OTHER, stopClock, type World, worldOn } from "../world.ts"
import { coreFile } from "./files.ts"
import { answerAll, type Case, type Findings, runCases } from "./findings.ts"
import { programOf, standsFor } from "./image.ts"
import { OwnPage } from "./own-page.ts"
import { chooseCore } from "./version.ts"

const PAGE = 4096
const PATH = "/open/late"
/** With so few pages in memory a step takes 16 of them, and a file that needs more has to leave memory in parts. */
const [PAGES, STEP_PAGES] = [256, 16]
const LONG = 3 * STEP_PAGES * PAGE + 100
const LONGER_THAN_MEMORY = 2 * PAGES * PAGE + 5
const [FIRST, OTHERS] = [0, 1]
/** How long a Worker may take until it asks the disk. */
const PATIENCE_MS = 10_000

enum Kept {
  /** Files are only in memory, and nobody can make room. */
  IN_MEMORY,
  ON_DISK,
}
/** Makes the file at `PATH` wait for these contents. A promised one waits for the page, and a program is one of the system. */
type Make = (files: World["files"], source: Int32Array, size: number) => number
const promised: Make = (files, source, size) => files.pend(PATH, source, size, 0o666)
const program: Make = (files, source, size) => files.imageFile(PATH, source, size)
/** A file that waits, the page, and a Worker. */
class Waiting {
  readonly h: Hand
  readonly world: World
  readonly page: OwnPage
  readonly bytes: Uint8Array
  readonly row: number
  readonly near: NearDisk | undefined
  /** Another Worker's look at the files, in TypeScript. */
  readonly other: World["files"]
  constructor(size = LONG, kept = Kept.IN_MEMORY, make = promised) {
    let near: NearDisk | undefined
    const world = worldOn(
      (memory, at) => {
        if (kept === Kept.ON_DISK) near = new NearDisk(memory, at, false)
        else formatFiles(memory, at, Durable.NO)
      },
      { pages: PAGES },
    )
    this.near = near
    this.world = world
    this.h = new Hand(false).with(world)
    this.page = new OwnPage(world)
    this.other = newWorker(world.kernel.memory, world.at, OTHER, world.tasks).files
    this.other.actFor(0, 0)
    this.bytes = programOf(size, 3)
    const errno = make(this.other, standsFor(FIRST), size)
    if (errno !== 0) throw new Error(`it can't be promised: ${errno}`)
    const stat = newStat()
    const found = this.other.stat(ROOT_INO, PATH, true, stat)
    if (found !== 0 || stat.row <= 0) throw new Error(`no promised file: ${found}`)
    this.row = stat.row
  }
  get isWaiting(): boolean {
    return this.page.rust.rows.sourceSlot(this.row) !== 0
  }
  get pagesLeft(): number {
    return this.other.w[Head.PAGES_LEFT]!
  }
  /** A Worker fills it. */
  filled(bytes = this.bytes, number = FIRST): Promise<number> {
    const { kernel, files } = this.world
    return fillWaiting(kernel, files, this.row, standsFor(number), bytes)
  }
  /** The same, but `act` comes in between as soon as the Worker waits for the disk. */
  async filledAround(f: Findings, act: () => Promise<void>): Promise<number> {
    const { kernel, files } = this.world
    const { row, bytes } = this
    const by = new Unfinished(NO_THREAD)
    by.filling = { row, file: this.page.rust.rows.identityOf(row), program: NO_PROGRAM, first: 0 }
    const attempt = (): number => kernel.core!.bring(by, { bytes, source: standsFor(FIRST) })
    files.waiter = Waiter.OWN
    f.equal("it waits for the disk", attempt(), BLOCK)
    f.isTrue("nothing is copied before that", by.filling!.first > 0)
    await act()
    files.waiter = Waiter.NOBODY
    return files.patient(attempt)
  }
  /** One step of the page. */
  step(first: number, bytes = this.bytes, file = this.page.rust.rows.identityOf(this.row)): number {
    const filling = { row: this.row, file, program: NO_PROGRAM, first }
    const next = this.page.rust.fill(filling, { bytes, source: standsFor(FIRST) })
    if (next === undefined) throw new Error("it isn't in Rust")
    return next
  }
  async contents(): Promise<Uint8Array> {
    const { other } = this
    const handle = await other.patient(() => other.open(ROOT_INO, PATH, OpenFlag.READ, 0))
    if (!(handle > 0)) throw new Error(`no file to read: ${handle}`)
    const into = new Uint8Array(this.bytes.length + PAGE)
    let done = 0
    for (;;) {
      const count = await other.patient(() => other.read(handle, into.subarray(done), done))
      if (!Number.isInteger(count) || count < 0 || count > into.length - done)
        throw new Error(`invalid read count: ${count}`)
      if (count === 0) break
      done += count
    }
    if ((await other.patient(() => other.close(handle))) !== 0)
      throw new Error("could not close the file")
    return into.subarray(0, done)
  }
  async isRight(f: Findings): Promise<void> {
    f.equal("it still waits", this.isWaiting, false)
    f.equal("its contents", Buffer.compare(await this.contents(), this.bytes), 0)
    f.isWhole(this.h)
    this.near?.end()
  }
  /** Until somebody has a question for the disk, and whose row it is in. Those of the Workers are in front. */
  async asked(): Promise<number> {
    const { w, at } = this.other
    const until = performance.now() + PATIENCE_MS
    const rows = Array.from({ length: (at.undo - Head.LOADS) / LoadField.WORDS }, (_, i) => i)
    for (;;) {
      const asked = rows.find(
        (row) => w[Head.LOADS + row * LoadField.WORDS + LoadField.STATE] === LoadState.ASKED,
      )
      if (asked !== undefined) return asked
      if (performance.now() > until) throw new Error("the Worker never asks the disk")
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
  }
}

const cases: Record<string, Case> = {
  async "the page keeps a file that waits, also when it has no name any more"(f) {
    const it = new Waiting()
    const { files, rust } = it.page
    f.equal("a file that waits for others", files.hold(it.row, standsFor(OTHERS)), 0)
    f.equal("a directory", files.hold(ROOT_INO, standsFor(FIRST)), 0)
    f.equal("no row", files.hold(0, standsFor(FIRST)), 0)
    const handle = files.hold(it.row, standsFor(FIRST))
    f.isTrue(`the handle: ${handle}`, handle > 0)
    f.equal("unlink", it.other.unlink(ROOT_INO, PATH), 0)
    f.equal("its row", files.inoOf(handle), it.row)
    f.equal("the fill", await it.filled(), 0)
    const stat = newStat()
    f.equal("the look", files.fstat(handle, stat), 0)
    f.equal("names", stat.nlink, 0)
    f.equal("bytes", stat.size, it.bytes.length)
    f.equal("what stands for them", stat.aux, 0)
    f.equal("a file that waits no longer", files.hold(it.row, standsFor(FIRST)), 0)
    f.equal("the end", rust.close(handle), 0)
    f.equal("the row afterwards", it.other.typeOf(it.row), 0)
    f.isWhole(it.h)
  },
  "the page can hold a pending file again after freeing a descriptor"(f) {
    const it = new Waiting()
    const { files } = it.page
    const hold = (): number => files.hold(it.row, standsFor(FIRST))
    const handles = Array.from({ length: MAX_FDS }, hold)
    f.equal("distinct handles", new Set(handles.filter((handle) => handle > 0)).size, MAX_FDS)
    f.equal("one too many", hold(), -Errno.MFILE)
    f.equal("free one descriptor", files.close(handles.pop()!), 0)
    const next = hold()
    f.isTrue("a new hold fits", next > 0)
    handles.push(next)
    for (const handle of handles) f.equal("release", files.close(handle), 0)
    f.isWhole(it.h)
  },
  async "the page puts contents into a file step by step"(f) {
    const it = new Waiting()
    const steps: number[] = []
    let first = 0
    do {
      f.equal(`it waits before page ${first}`, it.isWaiting, true)
      first = it.step(first)
      steps.push(first)
    } while (first > 0)
    f.equal(
      "where the steps begin",
      steps.join(),
      [1, 2, 3].map((n) => n * STEP_PAGES).join() + ",0",
    )
    await it.isRight(f)
  },
  async "a Worker puts them in"(f) {
    const it = new Waiting()
    f.equal("the fill", await it.filled(), 0)
    f.equal("another one", await it.filled(), 0)
    await it.isRight(f)
  },
  async "what the file doesn't wait for stays out"(f) {
    const it = new Waiting()
    const before = it.pagesLeft
    f.equal("others", await it.filled(it.bytes, OTHERS), 0)
    f.equal("too few", await it.filled(it.bytes.subarray(1)), -Errno.IO)
    f.equal("another file", it.step(0, it.bytes, it.page.rust.rows.identityOf(it.row) + 1), 0)
    f.equal("too few, by the page", it.step(0, it.bytes.subarray(1)), -Errno.IO)
    f.equal("it waits", it.isWaiting, true)
    f.equal("pages taken", before - it.pagesLeft, 0)
    f.equal("the fill", await it.filled(), 0)
    await it.isRight(f)
  },
  async "a file that is emptied between two steps stays empty"(f) {
    const it = new Waiting()
    const before = it.pagesLeft
    const first = it.step(0)
    if (first !== STEP_PAGES || it.pagesLeft >= before || !it.isWaiting)
      throw new Error(`no first step before truncate: ${first}`)
    const { other } = it
    const handle = other.open(ROOT_INO, PATH, OpenFlag.WRITE | OpenFlag.TRUNC, 0)
    if (!(handle > 0)) throw new Error(`could not truncate: ${handle}`)
    f.equal("close after truncate", other.close(handle), 0)
    f.equal("no longer waiting", it.isWaiting, false)
    f.equal("the next step", it.step(first), 0)
    f.equal("pages held by the page", it.other.w[Head.HELD + PAGE_OWNER], 0)
    f.equal("bytes", (await it.contents()).length, 0)
    f.equal("free pages", it.pagesLeft, before)
    f.isWhole(it.h)
  },
  async "a Worker waits until the disk has made room"(f) {
    const it = new Waiting(LONGER_THAN_MEMORY, Kept.ON_DISK)
    f.equal("the fill", await it.filled(), 0)
    await it.isRight(f)
  },
  // TypeScript goes on where it was, and the start of the file is zeros then.
  async "a Worker begins again when the program is replaced while it waits for the disk"(f) {
    for (const replaced of [[FIRST], [OTHERS, FIRST]]) {
      const it = new Waiting(LONGER_THAN_MEMORY, Kept.ON_DISK, program)
      const { other } = it
      const fill = it.filledAround(f, async () => {
        for (const number of replaced) {
          const put = (): number => program(other, standsFor(number), LONGER_THAN_MEMORY)
          f.equal(`program ${number}`, await other.patient(put), 0)
        }
      })
      f.equal("the fill", await fill, 0)
      await it.isRight(f)
    }
  },
  async "the page waits until the disk has made room"(f) {
    const it = new Waiting(LONGER_THAN_MEMORY, Kept.ON_DISK)
    const { files } = it.page
    let first = 0
    do first = await files.patient(() => it.step(first))
    while (first > 0)
    f.equal("the last step", first, 0)
    await it.isRight(f)
  },
  async "without room the file goes on waiting, until there is some"(f) {
    const it = new Waiting(LONGER_THAN_MEMORY)
    const before = it.pagesLeft
    f.equal("a Worker", await it.filled(), -Errno.NOSPC)
    f.equal("it waits", it.isWaiting, true)
    f.isWhole(it.h)
    f.equal("unlink", it.other.unlink(ROOT_INO, PATH), 0)
    f.isTrue("the pages are free again", it.pagesLeft >= before)
    f.isWhole(it.h)
  },
  async "a Worker hears why the disk can't make room, and the next try is a new one"(f) {
    const it = new Waiting(LONGER_THAN_MEMORY, Kept.ON_DISK)
    it.near!.end()
    const filling = it.filled()
    const asked = await it.asked()
    f.isTrue(`it asks in the row of a process: ${asked}`, asked < FIRST_PROCESS_LOAD)
    answerAll(it.h, -Errno.IO)
    f.equal("the fill", await filling, -Errno.IO)
    f.equal("it waits", it.isWaiting, true)
    f.isWhole(it.h)
  },
}

stopClock()
await chooseCore(process.env.LAB_CORE, coreFile)
await runCases(cases, () => false)

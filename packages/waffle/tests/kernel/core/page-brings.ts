/**
 * What the page brings into files that wait for it: it keeps such a file by its row, and a Worker or the page itself puts the contents
 * in. Both wait for the disk when there is little room. In a process of its own:
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/page-brings.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { Making, type Order } from "../../../kernel/core/making.ts"
import { ActsAs } from "../../../kernel/core/shared-numbers.ts"
import { NO_PROGRAM, NO_THREAD, Unfinished } from "../../../kernel/worker/task/unfinished.ts"
import type { WorkerCalls } from "../../../kernel/worker/task/binding.ts"
import { fillWaiting } from "../../../kernel/late/filled.ts"
import { Durable, Head, InodeField, LoadField, LoadState } from "../../../kernel/tables/store.ts"
import { Access, Errno, MAX_FDS, PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { FIRST_PROCESS_LOAD } from "../../../kernel/tables/memory.ts"
import { formatFiles } from "../core.ts"
import { newStat, OpenFlag, ROOT_INO } from "../../../kernel/tables/files.ts"
import { NearDisk } from "../late/near-disk.ts"
import { AT_CWD, newWorker, OTHER, stopClock, type World, WORKER, worldOn } from "../world.ts"
import { coreFile } from "./files.ts"
import { answerAll, type Case, type Findings, runCases } from "./findings.ts"
import { programOf, standsFor } from "./image.ts"
import { OwnPage } from "./own-page.ts"
import { queueClose } from "./queued-close.ts"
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
/** For whose contents the file at `PATH` waits. */
enum From {
  PAGE,
  /** It is a program of the system. */
  IMAGE,
}
/** It is there from now on, or waits for these contents in place of others. */
function orderFor(number: number, size: number, from: From): Order {
  const source = standsFor(number)
  const isOfImage = from === From.IMAGE
  return {
    kind: Making.LATER,
    path: PATH,
    mode: 0o666,
    size,
    source,
    ...(isOfImage && { isOfImage }),
  }
}
/** Makes the call again until it need not wait, as `fillWaiting` does. The Worker looks sooner once `by` has got on. */
function goOn(
  { files }: Pick<WorkerCalls, "files">,
  call: () => number,
  by: Unfinished,
): Promise<number> {
  return files.patient(call, by)
}
/** A file that waits, the page, and a Worker. */
class Waiting {
  readonly h: Hand
  readonly world: World
  readonly page: OwnPage
  readonly bytes: Uint8Array
  readonly row: number
  readonly near: NearDisk | undefined
  /** Another Worker with the same tables. */
  readonly other: World
  constructor(size = LONG, kept = Kept.IN_MEMORY, from = From.PAGE) {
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
    this.other = newWorker(world.kernel.memory, world.at, OTHER, world.tasks)
    this.bytes = programOf(size, 3)
    this.other.make([orderFor(FIRST, size, from)])
    this.row = this.other.rowOf(PATH)
    if (!this.isWaiting) throw new Error("the file waits for nothing")
  }
  get isWaiting(): boolean {
    return this.page.rust.rows.sourceSlot(this.row) !== 0
  }
  get pagesLeft(): number {
    return this.other.store[Head.PAGES_LEFT]!
  }
  /** 0 when no file has this row. */
  modeOf(row: number): number {
    const { store, at } = this.other
    return store[at.inode + row * InodeField.WORDS + InodeField.MODE]!
  }
  /** Where the first page of the file is, in memory or on the disk. 0 when nobody has put one there. */
  get firstPage(): number {
    const { store, at } = this.other
    return store[at.inode + this.row * InodeField.WORDS + InodeField.DIRECT]!
  }
  /** A Worker fills it. */
  filled(bytes = this.bytes, number = FIRST): Promise<number> {
    const { kernel, files } = this.world
    return fillWaiting(kernel.core!, files, this.row, standsFor(number), bytes)
  }
  /** The same, but `act` comes in between as soon as the Worker waits for the disk. */
  async filledAround(f: Findings, act: () => Promise<void>): Promise<number> {
    const { world, row, bytes } = this
    const by = new Unfinished(NO_THREAD)
    const filling = { row, file: this.page.files.identityOf(row), program: NO_PROGRAM, first: 0 }
    by.filling = filling
    const attempt = (): number => world.kernel.core!.bring(by, { bytes, source: standsFor(FIRST) })
    f.equal("it waits for the disk", attempt(), BLOCK)
    f.isTrue("it has copied something before that", filling.first > 0)
    f.equal("the lock while it waits", this.other.lockHolder, 0)
    f.equal("the file still waits", this.isWaiting, true)
    f.isTrue("the first page is there", this.firstPage !== 0)
    await act()
    f.equal("the call still has its copy", by.filling, filling)
    return goOn(world, attempt, by)
  }
  /** Another Worker says that the file is this program from now on. */
  async becomes(f: Findings, number: number): Promise<void> {
    const { other, bytes } = this
    const order = orderFor(number, bytes.length, From.IMAGE)
    f.equal(`program ${number}`, await other.files.patient(() => other.tryMaking(order)), 0)
    const { source } = this.page.factsOf(PATH)
    f.equal(`it waits for program ${number}`, source.join(), standsFor(number).join())
  }
  /** One step of the page. */
  step(first: number, bytes = this.bytes, file = this.page.rust.rows.identityOf(this.row)): number {
    const filling = { row: this.row, file, program: NO_PROGRAM, first }
    const next = this.page.rust.fill(filling, { bytes, source: standsFor(FIRST) })
    if (next === undefined) throw new Error("it isn't in Rust")
    return next
  }
  /** A program of the other Worker reads it. Where that would have to wait for a disk of this thread, the page does. */
  async contents(): Promise<Uint8Array> {
    if (!this.near) return this.other.root.read(PATH)
    const { rust, files } = this.page
    const beside = { acts: ActsAs.Itself }
    const open = (): number => rust.sure(rust.open(PATH, OpenFlag.READ, 0, beside))
    const handle = await files.patient(open)
    if (!(handle > 0)) throw new Error(`no file to read: ${handle}`)
    const into = new Uint8Array(this.bytes.length + PAGE)
    let done = 0
    for (;;) {
      const count = await files.patient(() => files.read(handle, into.subarray(done), done))
      if (!Number.isInteger(count) || count < 0 || count > into.length - done)
        throw new Error(`invalid read count: ${count}`)
      if (count === 0) break
      done += count
    }
    if (files.close(handle) !== 0) throw new Error("could not close the file")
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
    const { store: w, at } = this.other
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
    f.equal("unlink", it.other.root.unlink(PATH), 0)
    f.equal("its row", files.inoOf(handle), it.row)
    f.equal("the fill", await it.filled(), 0)
    const stat = newStat()
    f.equal("the look", files.fstat(handle, stat), 0)
    f.equal("names", stat.nlink, 0)
    f.equal("bytes", stat.size, it.bytes.length)
    f.equal("what stands for them", stat.aux, 0)
    f.equal("a file that waits no longer", files.hold(it.row, standsFor(FIRST)), 0)
    f.equal("the end", rust.close(handle), 0)
    f.equal("the row afterwards", it.modeOf(it.row), 0)
    f.isWhole(it.h)
  },
  // The last close and the freeing are two changes. A program can have asked for the contents before both, and the page hears it then.
  "the page keeps no file that waits to be freed"(f) {
    const it = new Waiting()
    const { files } = it.page
    const before = it.pagesLeft
    const handle = files.hold(it.row, standsFor(FIRST))
    f.isTrue(`the handle: ${handle}`, handle > 0)
    f.equal("unlink", it.other.root.unlink(PATH), 0)
    queueClose(it.page, handle)
    f.equal("the file that waits to be freed", it.other.store[Head.DYING], it.row)
    f.isTrue("it still says what it waited for", it.isWaiting)
    f.equal("the page keeps it", files.hold(it.row, standsFor(FIRST)), 0)
    it.other.kernel.core!.reap()
    f.equal("the row afterwards", it.modeOf(it.row), 0)
    f.equal("free pages", it.pagesLeft, before)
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
    const { by, tasks } = it.other
    const fd = by.open(tasks[0]!, AT_CWD, PATH, true, Open.TRUNC, Access.Write, 0, 0)
    if (!(fd >= 0)) throw new Error(`could not truncate: ${fd}`)
    f.equal("close after truncate", by.close(tasks[0]!, fd), 0)
    f.equal("no longer waiting", it.isWaiting, false)
    f.equal("the next step", it.step(first), 0)
    f.equal("pages held by the page", it.other.store[Head.HELD + PAGE_OWNER], 0)
    f.equal("bytes", (await it.contents()).length, 0)
    f.equal("free pages", it.pagesLeft, before)
    f.isWhole(it.h)
  },
  async "a Worker waits until the disk has made room"(f) {
    const it = new Waiting(LONGER_THAN_MEMORY, Kept.ON_DISK)
    f.equal("the fill", await it.filled(), 0)
    await it.isRight(f)
  },
  // Whoever goes on where it was leaves zeros at the start of the file.
  async "a Worker begins again when the program is replaced while it waits for the disk"(f) {
    const it = new Waiting(LONGER_THAN_MEMORY, Kept.ON_DISK, From.IMAGE)
    const fill = it.filledAround(f, async () => {
      await it.becomes(f, OTHERS)
      f.equal("the first page after that", it.firstPage, 0)
      await it.becomes(f, FIRST)
    })
    f.equal("the fill", await fill, 0)
    await it.isRight(f)
  },
  async "a Worker goes on when the same program is installed again while it waits for the disk"(f) {
    const it = new Waiting(LONGER_THAN_MEMORY, Kept.ON_DISK, From.IMAGE)
    const fill = it.filledAround(f, async () => {
      await it.becomes(f, FIRST)
      f.isTrue("the first page is still there", it.firstPage !== 0)
    })
    f.equal("the fill", await fill, 0)
    await it.isRight(f)
  },
  async "a Worker that has waited for the disk leaves a file alone that waits for others by then"(
    f,
  ) {
    const it = new Waiting(LONGER_THAN_MEMORY, Kept.ON_DISK, From.IMAGE)
    f.equal("the fill", await it.filledAround(f, () => it.becomes(f, OTHERS)), 0)
    f.equal("it waits", it.isWaiting, true)
    f.equal("the first page", it.firstPage, 0)
    f.equal("pages held by the Worker", it.other.store[Head.HELD + WORKER], 0)
    f.isWhole(it.h)
    f.equal("the fill with the others", await it.filled(it.bytes, OTHERS), 0)
    await it.isRight(f)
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
    f.equal("unlink", it.other.root.unlink(PATH), 0)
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

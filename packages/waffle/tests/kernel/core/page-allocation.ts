/** A program competes for pages while the page is between two steps of fd_allocate. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { Errno } from "../../../kernel/tables/layout.ts"
import {
  DIRECT_PAGES,
  Head,
  MEMORY_SHARE,
  PAGE,
  PAGE_WORDS,
  STEP_LOOKS,
  STEP_PAGES,
} from "../../../kernel/tables/store.ts"
import {
  makeWorld,
  newTask,
  newWorker,
  OTHER as PEER,
  tablesFor,
  USERS,
  WORKER,
  type World,
  worldOn,
} from "../world.ts"
import type { AllocationDisk } from "./allocation-disk.ts"
import { firstBatch, leavePending } from "./allocation-peer.ts"
import { afterSave, besideDisk, duringRecount, resizeSaved, Save } from "./allocation-saved.ts"
import { TimedCore } from "./checked.ts"
import type { Cases, Findings } from "./findings.ts"
import {
  allocate,
  bytesOf,
  close,
  fillAt,
  fillText,
  makeFarApart,
  open,
  readAt,
  resize,
  truncate,
  unlink,
  writeAt,
} from "./programs.ts"

const FILE = "/open/reserved"
const OTHER = "/open/other"
const PAGES = 80
const SIZE = PAGES * PAGE
const LAST = SIZE - 1
const LIMIT = PAGES + 1 // one indirect map
const LONG = (DIRECT_PAGES + PAGE_WORDS + STEP_LOOKS) * PAGE + 1
const WRITE_LIMIT = 2_000
export interface Page {
  readonly world: World
  open(path: string, flags: number, writes: boolean): number
  allocate(fd: number, offset: number, length: number): number | undefined
  close(fd: number): number
}

class Allocation {
  readonly fd: number
  readonly page: Page
  readonly free: number
  constructor(
    readonly f: Findings,
    make: (world: World) => Page,
    limit: number,
    readonly start = 0,
    readonly length = SIZE,
    readonly h = new Hand(false),
  ) {
    const { world } = this.h
    world.root.mount("/open", limit, 0o777)
    this.page = make(world)
    this.fd = this.page.open(FILE, Open.CREAT, true)
    f.isTrue("open", this.fd >= 0)
    this.free = this.left()
  }
  left(): number {
    return this.h.head(Head.PAGES_LEFT)
  }
  allocate(): number | undefined {
    return this.page.allocate(this.fd, this.start, this.length)
  }
  /** Run after a batch has committed, regardless of how many steps the count takes. */
  between(act: () => void, after = 1, expected: number = Errno.NOSPC): void {
    const { core } = this.page.world.kernel
    if (!(core instanceof TimedCore)) throw new Error("missing allocation clock")
    let before = this.left()
    let ran = false
    core.beforeTime = () => {
      if (this.left() === before) return
      before = this.left()
      if (--after > 0) return
      core.beforeTime = undefined
      ran = true
      act()
    }
    this.f.equal("allocation", this.allocate(), expected)
    this.f.isTrue("ran between batches", ran)
  }
  takeOne(): void {
    const fd = open(this.h, OTHER, Open.CREAT)
    this.f.isTrue("other file", fd >= 0)
    this.f.equal("competing write", fillAt(this.h, fd, 0, 1), 0)
    this.f.equal("close other", close(this.h, fd), 0)
  }
  finish(): void {
    this.f.equal("close", this.page.close(this.fd), 0)
    this.f.isWhole(this.h)
  }
}

/** Let another Worker overwrite a byte before every continuation. Reaching
 * the safety limit ends the test without ever giving the allocator a quiet turn. */
function withWriter(a: Allocation, fd: number, position: number, expected: number): void {
  const { f, h } = a
  const { core } = a.page.world.kernel
  if (!(core instanceof TimedCore)) throw new Error("missing allocation clock")
  const free = a.left()
  let steps = 0
  let writes = 0
  core.beforeTime = () => {
    if (steps++ === 0) return
    if (writes === WRITE_LIMIT) throw new Error("allocation stalled under a writer")
    if (expected === Errno.NOSPC) f.equal("no allocations while counting", a.left(), free)
    const count = fillText(h, "w")
    f.equal("competing write", writeAt(h, fd, position, count), 0)
    writes++
  }
  try {
    f.equal("result with the writer still active", a.allocate(), expected)
  } finally {
    core.beforeTime = undefined
  }
  f.isTrue("wrote at every continuation", writes > 0 && writes === steps - 1)
  f.equal("length", h.look(FILE).size, a.length)
  f.equal("read the last write", readAt(h, fd, position, 1), 0)
  f.equal("writer's byte", bytesOf(h)[0], "w".charCodeAt(0))
  f.equal("close writer", close(h, fd), 0)
}

const SAVED = "/saved"
const RETAINED = "/retained"

/** Exhaust the cache of a saved volume. The page cannot sleep to make room.
 * The disk Worker may commit the batch just before the rollback takes the lock. */
function onDisk(
  f: Findings,
  make: (world: World) => Page,
  disk: AllocationDisk,
  saved: boolean,
): void {
  const world = worldOn(disk.mount)
  const h = new Hand(false).with(world)
  const page = make(world)
  const fd = page.open(SAVED, Open.CREAT, true)
  f.isTrue("open on disk", fd >= 0)
  world.root.put(RETAINED, new Uint8Array([42]), 0o600)
  disk.save()
  const before = h.head(Head.DISK_FREE)
  const { core } = page.world.kernel
  if (!(core instanceof TimedCore)) throw new Error("missing allocation clock")
  let previous: number | undefined
  let pending = 0
  core.beforeTime = () => {
    const free = h.head(Head.PAGES_LEFT)
    if (free !== previous) {
      previous = free
      return
    }
    // The failed step gave back its pages. The next lock is for undo.
    pending = h.head(Head.DIRTY_PAGE_COUNT)
    if (saved) {
      disk.save()
      previous = h.head(Head.PAGES_LEFT)
    }
  }
  const result = page.allocate(fd, 0, world.at.pages * PAGE)
  core.beforeTime = undefined
  f.equal("no waiting after a partial allocation", result, Errno.INTR)
  f.isTrue("reached rollback with dirty pages", pending > 0)
  if (saved) f.equal("rollback keeps the saved pages mapped", h.head(Head.PAGES_LEFT), previous)
  f.equal("only unsaved pages can be returned", h.head(Head.PAGE_AGAIN) !== 0, !saved)
  f.equal("no published growth", h.look(SAVED).size, 0)
  disk.save()
  const charged = before - h.head(Head.DISK_FREE)
  f.isTrue("a batch was saved beyond EOF", charged > 0)
  f.isTrue("the saved batch stays charged", saved ? charged === pending : charged < pending)
  f.equal("truncate hidden pages", truncate(h, SAVED, 0), 0)
  f.equal("close", page.close(fd), 0)
  disk.save()
  f.equal("space after truncate", h.head(Head.DISK_FREE), before)
  f.isWhole(h)

  const memory = tablesFor(world.at)
  disk.mount(memory, world.at)
  const again = newWorker(memory, world.at, WORKER, [])
  again.tasks.push(newTask(again, USERS[0]!))
  h.with(again).as(0)
  f.equal("space after reopen", h.head(Head.DISK_FREE), before)
  f.equal("length after reopen", h.look(SAVED).size, 0)
  const reader = open(h, RETAINED)
  f.isTrue("reopen retained file", reader >= 0)
  f.equal("read retained file", readAt(h, reader, 0, 1), 0)
  f.equal("retained byte", bytesOf(h)[0], 42)
  f.equal("close reader", close(h, reader), 0)
  f.isWhole(h)
}

function afterUndo(a: Allocation, initial: number): void {
  const { f, h } = a
  const fd = open(h, FILE, Open.CREAT)
  f.isTrue("program opens the same file", fd >= 0)
  if (initial > 0) f.equal("make a sparse file", resize(h, fd, initial), 0)
  const undo = firstBatch(f, h, fd, SIZE)
  const held = a.left()
  const { core } = a.page.world.kernel
  if (!(core instanceof TimedCore)) throw new Error("missing allocation clock")
  let ran = false
  core.afterFirstStep(() => {
    ran = true
    f.equal("the second caller passed the first batch", a.left(), held)
    const world = h.world
    h.with(h.other).as(1)
    a.takeOne()
    h.with(world).as(0)
    undo()
    f.equal("only the other file remains", a.left(), a.free - 1)
  })
  f.equal("second caller counts the missing pages again", a.allocate(), Errno.NOSPC)
  f.isTrue("undo ran between steps", ran)
  f.equal("length after both failures", h.look(FILE).size, initial)
  f.equal("no partial reservation", a.left(), a.free - 1)
  f.equal("close program", close(h, fd), 0)
  a.finish()
}

const LONG_PAGES = Math.ceil(LONG / PAGE)
const LONG_LIMIT = LONG_PAGES + 1 + Math.ceil((LONG_PAGES - DIRECT_PAGES) / PAGE_WORDS)
const LONG_CACHE = Math.ceil(LONG_LIMIT / MEMORY_SHARE) + STEP_PAGES

enum Reclaim {
  None,
  Restart,
  Allocator,
  Peer,
}
function tightBudget(
  f: Findings,
  make: (world: World) => Page,
  writes: readonly number[],
  reclaim = Reclaim.None,
): void {
  const h = new Hand(false).with(makeWorld(false, LONG_CACHE))
  const a = new Allocation(f, make, LONG_LIMIT, 0, LONG, h)
  makeFarApart(h, FILE)
  const fd = open(h, FILE, Open.CREAT)
  const { core } = a.page.world.kernel
  if (!(core instanceof TimedCore)) throw new Error("missing allocation clock")
  let steps = 0
  const filled: number[] = []
  if (reclaim === Reclaim.Allocator || reclaim === Reclaim.Peer) leavePending(f, h)
  core.beforeTime = () => {
    if (steps === WRITE_LIMIT) throw new Error("allocation stalled while filling holes")
    if (reclaim === Reclaim.Restart && steps === 1) {
      f.equal("lose the last page", resize(h, fd, LONG - 1), 0)
      leavePending(f, h)
    }
    if (!writes.includes(steps++)) return
    if (reclaim === Reclaim.Peer) h.world.kernel.core!.reap()
    // Stay below the first few batches, within the part already counted.
    const offset = LONG - 2 - filled.length * STEP_PAGES * PAGE
    const free = a.left()
    f.equal("fill a counted hole", fillAt(h, fd, offset, 1), 0)
    f.equal("the writer paid for one page", a.left(), free - 1)
    filled.push(offset)
  }
  f.equal("everything fits on the first call", a.allocate(), 0)
  core.beforeTime = undefined
  f.equal("all writes ran", filled.length, writes.length)
  f.equal("whole range backed", a.left(), a.free - LONG_LIMIT)
  for (const offset of filled) {
    f.equal("read the peer's write", readAt(h, fd, offset, 1), 0)
    f.equal("peer's byte", bytesOf(h)[0], 1)
  }
  f.equal("close writer", close(h, fd), 0)
  a.finish()
}

export function allocationCases(make: (world: World) => Page): Cases {
  const saveDuringCount = (f: Findings, save: Save): void =>
    besideDisk((disk) => afterSave(f, disk, LONG, LONG_LIMIT, LONG_CACHE, save), LONG_LIMIT + 64)
  return {
    "page memfd allocation returns a dirty batch before a disk Worker saves and reopens"(f) {
      besideDisk((disk) => onDisk(f, make, disk, false))
    },
    "page memfd allocation keeps a batch saved by the disk Worker until truncate and reopen"(f) {
      besideDisk((disk) => onDisk(f, make, disk, true))
    },
    "page memfd allocation backs the saved batch again after a cut to zero"(f) {
      besideDisk((disk) => resizeSaved(f, make, disk, 0, SIZE, 0))
    },
    "page memfd allocation backs the saved batch again after growth to one page"(f) {
      besideDisk((disk) => resizeSaved(f, make, disk, 0, SIZE, PAGE))
    },
    "page memfd allocation backs an evicted leaf under a resident outer map after a cut"(f) {
      const start = (DIRECT_PAGES + PAGE_WORDS) * PAGE
      besideDisk((disk) => resizeSaved(f, make, disk, start, SIZE, 0))
    },
    "page memfd allocation at capacity survives two saves and two filled holes"(f) {
      besideDisk(
        (disk) => duringRecount(f, disk, LONG, LONG_LIMIT, LONG_CACHE, false),
        LONG_LIMIT + 64,
      )
    },
    "page memfd allocation at capacity survives a cut before the recount"(f) {
      besideDisk(
        (disk) => duringRecount(f, disk, LONG, LONG_LIMIT, LONG_CACHE, true),
        LONG_LIMIT + 64,
      )
    },
    "page memfd allocation fits after a save frees room and a writer fills a counted hole"(f) {
      saveDuringCount(f, Save.WhenAsked)
    },
    "page memfd allocation fits with a pending last close and a counted hole filled"(f) {
      tightBudget(f, make, [1], Reclaim.Allocator)
    },
    "page memfd allocation fits when a peer reaps the last close and fills a counted hole"(f) {
      tightBudget(f, make, [1], Reclaim.Peer)
    },
    "page memfd allocation reclaims a pending close on a count restarted by a loss"(f) {
      tightBudget(f, make, [2], Reclaim.Restart)
    },
    "page memfd allocation refuses a range still one page short after saving"(f) {
      saveDuringCount(f, Save.OneShort)
    },
    "page memfd allocation fits when the disk frees space between count steps"(f) {
      saveDuringCount(f, Save.DuringCount)
    },
    "page memfd allocation refuses 80 holes with 70 pages left"(f) {
      const a = new Allocation(f, make, 70)
      const fd = open(a.h, FILE, Open.CREAT)
      f.equal("sparse length", resize(a.h, fd, SIZE), 0)
      f.equal("no room", a.allocate(), Errno.NOSPC)
      f.equal("length", a.h.look(FILE).size, SIZE)
      f.equal("no pages taken", a.left(), a.free)
      f.equal("close sparse file", close(a.h, fd), 0)
      a.finish()
    },
    "page memfd allocation counts a long sparse file under continuous writes"(f) {
      const a = new Allocation(f, make, 70, 0, LONG)
      makeFarApart(a.h, FILE)
      f.equal("length before", a.h.look(FILE).size, LONG)
      const fd = open(a.h, FILE, Open.CREAT)
      const free = a.left()
      withWriter(a, fd, (DIRECT_PAGES + PAGE_WORDS) * PAGE, Errno.NOSPC)
      f.equal("no partial reservation", a.left(), free)
      a.finish()
    },
    "page memfd allocation reserves every hole under continuous writes"(f) {
      const a = new Allocation(f, make, LIMIT)
      const fd = open(a.h, FILE, Open.CREAT)
      f.equal("back the last byte", fillAt(a.h, fd, LAST, 1), 0)
      withWriter(a, fd, LAST, 0)
      f.equal("whole range backed", a.left(), a.free - LIMIT)
      a.finish()
    },
    "page memfd allocation shares an exact fit with a writer filling a counted hole"(f) {
      const a = new Allocation(f, make, LIMIT)
      const fd = open(a.h, FILE, Open.CREAT)
      a.between(() => f.equal("fill a lower hole", fillAt(a.h, fd, 0, 1), 0), 1, 0)
      f.equal("whole range backed", a.left(), a.free - LIMIT)
      f.equal("new length", a.h.look(FILE).size, SIZE)
      f.equal("close writer", close(a.h, fd), 0)
      a.finish()
    },
    "page memfd allocation fits a tight budget when a writer fills a counted hole"(f) {
      tightBudget(f, make, [1])
    },
    "page memfd allocation fits a tight budget with two counted holes filled"(f) {
      tightBudget(f, make, [1, 3])
    },
    "page memfd allocation sees a peer undo pages beyond EOF"(f) {
      afterUndo(new Allocation(f, make, LIMIT), 0)
    },
    "page memfd allocation sees a peer undo pages inside a sparse file"(f) {
      afterUndo(new Allocation(f, make, LIMIT), SIZE)
    },
    "page memfd allocation and a competing allocation both finish at exact capacity"(f) {
      const a = new Allocation(f, make, LIMIT)
      const fd = open(a.h, FILE, Open.CREAT)
      a.between(
        () => {
          f.equal("the program finishes first", allocate(a.h, fd, 0, SIZE), 0)
          f.equal("the full range is backed", a.left(), a.free - LIMIT)
        },
        1,
        0,
      )
      f.equal("the same pages back both calls", a.left(), a.free - LIMIT)
      f.equal("length", a.h.look(FILE).size, SIZE)
      f.equal("close program", close(a.h, fd), 0)
      a.finish()
    },
    "page memfd allocation replaces holes after a cut and a last-page write"(f) {
      const a = new Allocation(f, make, LIMIT)
      const fd = open(a.h, FILE, Open.CREAT)
      a.between(
        () => {
          f.equal("cut", resize(a.h, fd, 0), 0)
          f.equal("discarded the whole batch", a.left(), a.free)
          f.equal("write near end", fillAt(a.h, fd, LAST - 1, 1), 0)
          f.equal("shorter after the write", a.h.look(FILE).size, LAST)
        },
        1,
        0,
      )
      f.equal("allocation grows the file", a.h.look(FILE).size, SIZE)
      f.equal("whole range backed", a.left(), a.free - LIMIT)
      f.equal("read the peer's write", readAt(a.h, fd, LAST - 1, 1), 0)
      f.equal("peer's byte", bytesOf(a.h)[0], 1)
      f.equal("close writer", close(a.h, fd), 0)
      a.finish()
    },
    "page memfd allocation restarts after a truncate removed the reserved suffix"(f) {
      const a = new Allocation(f, make, LIMIT)
      const fd = open(a.h, FILE, Open.CREAT)
      a.between(() => f.equal("cut to zero", resize(a.h, fd, 0), 0), 1, 0)
      f.equal("allocation follows the cut", a.h.look(FILE).size, SIZE)
      f.equal("whole range backed", a.left(), a.free - LIMIT)
      f.equal("close writer", close(a.h, fd), 0)
      a.finish()
    },
    "page memfd allocation starts fresh on a reused inode and keeps a larger length"(f) {
      const a = new Allocation(f, make, LIMIT)
      const { h } = a
      const row = h.world.rowOf(FILE)
      const counter = h.world.at.losses + row
      const before = h.world.store[counter]
      const fd = open(h, FILE, Open.CREAT)
      f.equal("write two bytes", fillAt(h, fd, 0, 2), 0)
      f.equal("a write keeps the counter", h.world.store[counter], before)
      f.equal("shrink within a page", resize(h, fd, 1), 0)
      f.isTrue("the shrink changes the counter", h.world.store[counter] !== before)
      f.equal("close writer", close(h, fd), 0)
      f.equal("unlink", unlink(h, FILE), 0)
      a.finish()
      const next = open(h, OTHER, Open.CREAT)
      f.equal("same slot", h.world.rowOf(OTHER), row)
      f.equal("grow past the request", resize(h, next, SIZE + PAGE), 0)
      f.equal("allocate in the new file", allocate(h, next, 0, SIZE), 0)
      f.equal("whole range backed", a.left(), a.free - LIMIT)
      f.equal("larger length kept", h.look(OTHER).size, SIZE + PAGE)
      f.equal("close new file", close(h, next), 0)
      f.isWhole(h)
    },
    "page memfd allocation checks lower pages again after a stale zero count"(f) {
      const a = new Allocation(f, make, LIMIT)
      const fd = open(a.h, FILE, Open.CREAT)
      const keep = DIRECT_PAGES - 1
      // Only the top batch has holes. The peer removes it and makes the
      // first six pages sparse again before the next batch can run.
      const seeded = 64
      for (let i = 0; i < seeded; i++) f.equal("seed a lower page", fillAt(a.h, fd, i * PAGE, 1), 0)
      a.between(
        () => {
          f.equal("discard", resize(a.h, fd, 0), 0)
          f.equal("grow sparse", resize(a.h, fd, keep * PAGE), 0)
        },
        1,
        0,
      )
      f.equal("allocation follows sparse growth", a.h.look(FILE).size, SIZE)
      f.equal("all new holes backed", a.left(), a.free - LIMIT)
      f.equal("close writer", close(a.h, fd), 0)
      a.finish()
    },
    "page memfd allocation counts only missing data and maps"(f) {
      const a = new Allocation(f, make, LIMIT)
      const fd = open(a.h, FILE, Open.CREAT)
      f.equal("write the last byte", fillAt(a.h, fd, LAST, 1), 0)
      f.equal("fits exactly", a.allocate(), 0)
      f.equal("all pages taken once", a.left(), a.free - LIMIT)
      f.equal("allocate again", a.allocate(), 0)
      f.equal("read back", readAt(a.h, fd, LAST, 1), 0)
      f.equal("existing byte", bytesOf(a.h)[0], 1)
      f.equal("close reader", close(a.h, fd), 0)
      a.finish()
    },
    "page memfd allocation loses space to another file before publishing growth"(f) {
      const a = new Allocation(f, make, LIMIT)
      a.between(() => {
        f.equal("length between steps", a.h.look(FILE).size, 0)
        a.takeOne()
      })
      f.equal("length after failure", a.h.look(FILE).size, 0)
      f.equal("only the competitor kept a page", a.left(), a.free - 1)
      a.finish()
    },
    "page memfd allocation returns only the holes it filled in a mixed batch"(f) {
      const a = new Allocation(f, make, LIMIT)
      const fd = open(a.h, FILE, Open.CREAT)
      f.equal("write a byte in the first batch", fillAt(a.h, fd, LAST, 1), 0)
      const free = a.left()
      a.between(() => a.takeOne())
      f.equal("all new holes returned", a.left(), free - 1)
      f.equal("read the old byte", readAt(a.h, fd, LAST, 1), 0)
      f.equal("old byte", bytesOf(a.h)[0], 1)
      f.equal("close reader", close(a.h, fd), 0)
      a.finish()
    },
    "page memfd allocation skips the gap and returns both levels of a new map"(f) {
      const start = (DIRECT_PAGES + PAGE_WORDS) * PAGE
      const a = new Allocation(f, make, PAGES + 2, start)
      a.between(() => a.takeOne())
      f.equal("no growth", a.h.look(FILE).size, 0)
      f.equal("both levels returned", a.left(), a.free - 1)
      f.equal("remove competitor", unlink(a.h, OTHER), 0)
      f.equal("fits exactly", a.allocate(), 0)
      f.equal("no pages in the gap", a.left(), a.free - PAGES - 2)
      f.equal("final size", a.h.look(FILE).size, start + SIZE)
      a.finish()
    },
    "page memfd allocation beyond the last batch stays charged until truncate"(f) {
      const a = new Allocation(f, make, LIMIT)
      const fd = open(a.h, FILE, Open.CREAT)
      let charged = 0
      a.between(() => {
        charged = a.free - a.left()
        a.takeOne()
      }, 2)
      f.equal("no growth", a.h.look(FILE).size, 0)
      const left = a.free - a.left() - 1
      f.isTrue("the last batch was returned, the first remains", left > 0 && left < charged)
      f.equal("truncate", resize(a.h, fd, 0), 0)
      f.equal("all reservations returned", a.left(), a.free - 1)
      f.equal("close", close(a.h, fd), 0)
      a.finish()
    },
    "page memfd allocation leaves more than one truncate step beyond EOF"(f) {
      const h = new Hand(false).with(makeWorld(false, 4 * STEP_PAGES))
      const pages = 2 * STEP_PAGES - 1 // the last page holds the map
      const a = new Allocation(f, make, pages + 1, 0, pages * PAGE, h)
      a.between(() => a.takeOne(), 6)
      f.isTrue("more than a step remains", a.free - a.left() > STEP_PAGES + 1)
      const { core } = h.world.kernel
      if (!(core instanceof TimedCore)) throw new Error("missing truncate clock")
      let seen = false
      core.afterFirstStep(() => {
        seen = true
        f.equal("still empty during truncate", h.look(FILE).size, 0)
      })
      f.equal("truncate by name", truncate(h, FILE, 0), 0)
      f.isTrue("a second step ran", seen)
      f.equal("still empty", h.look(FILE).size, 0)
      f.equal("all reservations returned", a.left(), a.free - 1)
      a.finish()
    },
    "a longer file keeps what a peer appends, however many pages an allocation left behind it"(f) {
      const h = new Hand(false).with(makeWorld(false, 4 * STEP_PAGES))
      const pages = 2 * STEP_PAGES - 1 // the last page holds the map
      const a = new Allocation(f, make, pages + 1, 0, pages * PAGE, h)
      a.between(() => a.takeOne(), 6)
      f.isTrue("more than a step remains", a.free - a.left() > STEP_PAGES + 2)
      const fd = open(h, FILE, Open.CREAT)
      const { world } = h
      const { core, memory } = world.kernel
      if (!(core instanceof TimedCore)) throw new Error("missing truncate clock")
      const peer = newWorker(memory, world.at, PEER, world.tasks)
      const append = (): void => {
        const { size } = h.look(FILE)
        h.with(peer).as(0)
        f.equal("append", fillAt(h, fd, size, 1), 0)
        h.with(world)
      }
      let steps = 1
      core.afterFirstStep(() => {
        steps++
        append()
      })
      f.equal("grow", resize(h, fd, PAGE), 0)
      core.beforeTime = undefined
      f.equal("steps", steps, 1)
      if (steps === 1) append()
      f.equal("the appended byte stays", h.look(FILE).size, PAGE + 1)
      f.equal("cut to zero", resize(h, fd, 0), 0)
      f.equal("all reservations returned", a.left(), a.free - 1)
      f.equal("close", close(h, fd), 0)
      a.finish()
    },
    "page memfd allocation keeps an old page and a writer's new byte"(f) {
      const a = new Allocation(f, make, LIMIT)
      const fd = open(a.h, FILE, Open.CREAT)
      f.equal("existing byte", fillAt(a.h, fd, 0, 1), 0)
      f.equal("sparse length", resize(a.h, fd, SIZE), 0)
      a.between(() => {
        f.equal("write into the reservation", fillAt(a.h, fd, LAST, 1), 0)
        a.takeOne()
      })
      for (const offset of [0, LAST]) {
        f.equal("read back", readAt(a.h, fd, offset, 1), 0)
        f.equal("writer's byte", bytesOf(a.h)[0], 1)
      }
      f.equal("truncate", resize(a.h, fd, 0), 0)
      f.equal("only the competitor kept a page", a.left(), a.free - 1)
      f.equal("close writer", close(a.h, fd), 0)
      a.finish()
    },
    "page memfd allocation stopped between batches leaves its pages for final release"(f) {
      const a = new Allocation(f, make, LIMIT)
      const { core } = a.page.world.kernel
      if (!(core instanceof TimedCore)) throw new Error("missing allocation clock")
      const stop = new Error("stopped after a batch")
      core.beforeTime = () => {
        if (a.left() === a.free) return
        core.beforeTime = undefined
        throw stop
      }
      let caught: unknown
      try {
        a.allocate()
      } catch (error) {
        caught = error
      }
      f.equal("stopped", caught, stop)
      f.equal("no growth", a.h.look(FILE).size, 0)
      f.isTrue("committed pages are charged", a.left() < a.free)
      f.isWhole(a.h)
      f.equal("unlink", unlink(a.h, FILE), 0)
      a.finish()
      f.equal("final release", a.left(), a.free)
    },
  }
}

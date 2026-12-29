/** A program competes for pages while the page is between two steps of fd_allocate. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { PAGE } from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { DIRECT_PAGES, Errno, Head, PAGE_WORDS, STEP_LOOKS, STEP_PAGES } from "../core.ts"
import { makeWorld, type World } from "../world.ts"
import { TimedCore } from "./checked.ts"
import type { Cases, Findings } from "./findings.ts"
import {
  bytesOf,
  close,
  fillAt,
  makeFarApart,
  open,
  readAt,
  resize,
  truncate,
  unlink,
} from "./programs.ts"

const FILE = "/open/reserved"
const OTHER = "/open/other"
const PAGES = 80
const SIZE = PAGES * PAGE
const LAST = SIZE - 1
const LIMIT = PAGES + 1 // one indirect map
interface Page {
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
  between(act: () => void, after = 1): void {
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
    this.f.equal("allocation", this.allocate(), Errno.NOSPC)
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

export function allocationCases(make: (world: World) => Page): Cases {
  return {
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
    "page memfd allocation counts a long sparse file across lock releases"(f) {
      const length = (DIRECT_PAGES + PAGE_WORDS + STEP_LOOKS) * PAGE + 1
      const a = new Allocation(f, make, 70, 0, length)
      makeFarApart(a.h, FILE)
      f.equal("length before", a.h.look(FILE).size, length)
      const free = a.left()
      const { core } = a.page.world.kernel
      if (!(core instanceof TimedCore)) throw new Error("missing allocation clock")
      let counted = false
      core.afterFirstStep(() => {
        counted = true
        f.equal("no allocations while counting", a.left(), free)
      })
      f.equal("no room", a.allocate(), Errno.NOSPC)
      f.isTrue("count released the lock", counted)
      f.equal("no partial reservation", a.left(), free)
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

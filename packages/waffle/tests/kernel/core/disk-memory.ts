/**
 * Pages of files in memory leave the cache for the disk Worker's own memory and come back, while programs change the files.
 * `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/disk-memory.ts [CASE...]`
 */
import { Making } from "../../../kernel/core/making.ts"
import { MemoryInRust } from "../../../kernel/core/disk/memory.ts"
import type { PagesInRust } from "../../../kernel/core/disk/pages.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { endDisk } from "../../../../../lab/combined/core/stops.ts"
import { checkDisk } from "../audit/disk.ts"
import { DISK_OWNER } from "../../../kernel/tables/layout.ts"
import { Errno } from "../../../kernel/tables/files.ts"
import { Head, InodeField } from "../../../kernel/tables/store.ts"
import type { MemoryPlaces } from "../../../store/cache/memory-places.ts"
import { cacheOf, OTHER, stopClock, takesPages } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { atOnce, CREATE, isLeftOutIn, PAGE, pagesOf, Volume } from "./disk-volume.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { bytesOf, fillAt, mkdir, parking, readAt, resize, unlink } from "./programs.ts"
import { chooseCore } from "./version.ts"

const PATH = "/memory/file"
/** Some of these are named in a page of the file's map. */
const PAGES = 10
/** All files in memory have no more. */
const MOST = 64
/** So many are free, and the file has more. */
const FEW = 3

const NO_MEMORY = new RangeError("Array buffer allocation failed")
/** In milliseconds. After it a browser that had no memory is asked again. */
const A_WHILE = 1000

const patternAt = (place: number): number => 1 + (place % 251)

/** A file in memory beside a disk. */
class InMemory {
  readonly volume = new Volume()
  readonly fd: number
  /** What it has to say. */
  private wanted = new Uint8Array(0)
  constructor(
    readonly f: Findings,
    pages = PAGES,
  ) {
    const { h, disk } = this.volume
    h.world.files.loader = disk.loader
    parking.park = () => disk.serveLoads()
    mkdir(h, "/memory")
    h.world.root.make({ kind: Making.MOUNT, path: "/memory", mode: 0o755, pages: MOST })
    this.fd = h.open(PATH, CREATE)
    this.write(0, pages)
  }
  /** Writes so many pages from this one on. */
  write(first: number, count: number): void {
    const { h } = this.volume
    const errno = fillAt(h, this.fd, first * PAGE, count * PAGE)
    this.f.equal(`writing ${count} pages`, errno, 0)
    const before = this.wanted
    this.wanted = new Uint8Array(Math.max(before.length, (first + count) * PAGE))
    this.wanted.set(before)
    for (let at = 0; at < count * PAGE; at++) this.wanted[first * PAGE + at] = patternAt(at)
  }
  resize(pages: number): void {
    resize(this.volume.h, this.fd, pages * PAGE)
    const before = this.wanted
    this.wanted = new Uint8Array(pages * PAGE)
    this.wanted.set(before.subarray(0, pages * PAGE))
  }
  /** All that can leaves the cache. */
  letGo(): void {
    const { h, disk, at } = this.volume
    // The first time takes away the second chance.
    for (let time = 0; time < 2; time++)
      cacheOf<PagesInRust>(disk).letGo(0, h.head(Head.PAGE_HIGH) - 1, at.pages)
  }
  /** So many of its pages are in the cache. */
  get here(): number {
    return pagesOf(this.volume, PATH).length
  }
  /** And of so many somebody else has to have the bytes. */
  get away(): number {
    return this.wanted.length / PAGE - this.here
  }
  get places(): MemoryPlaces {
    return this.volume.disk.memory.places
  }
  get row(): number {
    return this.volume.h.world.rowOf(PATH)
  }
  /** What programs read is what they have written, and nobody keeps more than that. */
  isRight(what: string): void {
    const { f, wanted } = this
    const { h } = this.volume
    const STEP = 8 * PAGE
    for (let from = 0; from < wanted.length; from += STEP) {
      const count = Math.min(STEP, wanted.length - from)
      f.equal(`${what}: reading from ${from} on`, readAt(h, this.fd, from, count), 0)
      const got = bytesOf(h)
      f.equal(`${what}: how many bytes`, got.length, count)
      const wrong = got.findIndex((byte, at) => byte !== wanted[from + at])
      f.equal(`${what}: the first wrong byte from ${from} on`, wrong, -1)
    }
    this.isWhole(what)
  }
  /** The tables agree with each other, and with what the disk Worker keeps. */
  isWhole(what: string): void {
    const { h, disk } = this.volume
    this.f.isWhole(h)
    this.f.equal(`${what}: the disk Worker's places`, checkDisk(h.world.files, disk).join("; "), "")
  }
  /** After a round through all places the disk Worker keeps only what a file names. */
  hasNoLostPlace(what: string): void {
    const { disk } = this.volume
    this.volume.h.world.store[Head.PLACES_LOST] = MOST
    let steps = 0
    do disk.memory.step()
    while (++steps < MOST && this.volume.h.head(Head.PLACES_LOST) !== 0)
    this.f.equal(`${what}: places to look for`, this.volume.h.head(Head.PLACES_LOST), 0)
    this.f.equal(`${what}: places in use`, this.places.used, this.away)
  }
}

/** Others read the second page. They only look, and nobody brings them anything. */
class Reads {
  told = 0
  waits = 0
  constructor(private readonly file: InMemory) {
    parking.park = undefined
  }
  readonly look = (h: Hand): void => {
    const { f, fd } = this.file
    const errno = atOnce(h, () => readAt(h, fd, PAGE, 1))
    if (errno === undefined) return void this.waits++
    this.told++
    const [byte] = bytesOf(h)
    if (errno !== 0 || byte !== patternAt(PAGE))
      f.equal(`reading with errno ${errno}`, byte, patternAt(PAGE))
  }
}

/** Runs `work` while time stands still, but for what `pass` lets go by. */
function withStoppedTime(work: (pass: (ms: number) => void) => void): void {
  const { now } = performance
  let time = performance.now()
  performance.now = () => time
  try {
    work((ms) => void (time += ms))
  } finally {
    performance.now = now
  }
}
/** A browser that has memory for so many places, and for more when `places` grows. It says how often it has refused. */
function limitedTo(file: InMemory, places: number, error: unknown): { places: number; no: number } {
  const browser = { places, no: 0 }
  const kept = file.places
  const put = kept.put.bind(kept)
  kept.put = (row, index, page) => {
    if (kept.used < browser.places) return put(row, index, page)
    browser.no++
    throw error
  }
  return browser
}

/** What programs do to the file while its pages are on their way. Some of them lose their page by it, and some don't. */
const changes: Readonly<Record<string, (file: InMemory) => void>> = {
  "is written": (file) => file.write(2, 1),
  "gets shorter": (file) => file.resize(FEW),
  "gets shorter and longer again": (file) => {
    file.resize(FEW)
    file.write(FEW, PAGES - FEW)
  },
  "is empty for a moment": (file) => {
    file.resize(0)
    file.write(0, PAGES)
  },
}

const cases: Cases = {
  "all pages leave and come back"(f) {
    const file = new InMemory(f)
    const free = file.volume.h.head(Head.PAGES_LEFT)
    file.letGo()
    file.isWhole("away")
    f.equal("pages in the cache", file.here, 0)
    f.equal("places in use", file.places.used, PAGES)
    f.equal("free pages", file.volume.h.head(Head.PAGES_LEFT), free + PAGES)
    file.isRight("afterwards")
    f.equal("places in use afterwards", file.places.used, 0)
  },
  "pages set aside stay accounted for when their file is removed before the disk answers"(f) {
    const file = new InMemory(f, FEW)
    const { h, core, at, disk } = file.volume
    const free = h.head(Head.PAGES_LEFT)
    const { aside } = core.letPagesGo(0, h.head(Head.PAGE_HIGH) - 1, at.pages)
    f.equal("pages set aside", aside.length, FEW)
    f.isWhole(h)
    h.world.five.close(file.fd)
    f.equal("removing the file", unlink(h, PATH), 0)
    f.equal("pages free before the answer", h.head(Head.PAGES_LEFT), free)
    f.isWhole(h)
    if (!(disk.memory instanceof MemoryInRust)) throw new Error("expected the Rust disk helpers")
    f.equal("copies still needed", disk.memory.putAside(aside), 0)
    f.equal("pages still set aside", h.head(Head.HELD + DISK_OWNER), 0)
    f.equal("pages free after the answer", h.head(Head.PAGES_LEFT), free + FEW)
    f.equal("places still used", file.places.used, 0)
    file.isWhole("after the answer")
  },
  "a file that changes while its pages leave says what was written"(f) {
    for (const [what, change] of Object.entries(changes)) {
      const file = new InMemory(f)
      const { core } = file.volume
      const settle = core.settleAside.bind(core)
      let named = 0
      core.settleAside = (places) => {
        if (named === 0) change(file)
        named += places.length
        return settle(places)
      }
      file.letGo()
      f.isTrue(`${what}: only ${named} pages were to leave`, named >= PAGES)
      f.equal(`${what}: places in use`, file.places.used, file.away)
      file.isWhole(`${what}, away`)
      file.isRight(what)
      file.hasNoLostPlace(what)
    }
  },
  "a file that changes while its pages come says what was written"(f) {
    for (const [what, change] of Object.entries(changes)) {
      const file = new InMemory(f)
      const { core, disk } = file.volume
      file.letGo()
      const arrived = core.asideArrived.bind(core)
      let times = 0
      core.asideArrived = (row) => {
        if (times++ === 0) change(file)
        return arrived(row)
      }
      f.equal(`${what}: the pages`, disk.load(file.row, 0, PAGES), 0)
      f.isTrue(`${what}: none has come`, times > 0)
      file.isRight(what)
      file.hasNoLostPlace(what)
    }
  },
  "another file that gets the row while pages come has only its own"(f) {
    const file = new InMemory(f)
    const { h, core, disk } = file.volume
    file.letGo()
    const { row } = file
    const arrived = core.asideArrived.bind(core)
    let next = 0
    core.asideArrived = (asked) => {
      core.asideArrived = arrived
      h.world.five.close(file.fd)
      unlink(h, PATH)
      next = h.open("/memory/next", CREATE)
      fillAt(h, next, 0, FEW * PAGE)
      return arrived(asked)
    }
    const free = h.head(Head.PAGES_LEFT)
    f.equal("the pages", disk.load(row, 0, PAGES), 0)
    f.equal("the row", h.world.rowOf("/memory/next"), row)
    // The page of the map that the first file had is free now.
    f.equal("free pages", h.head(Head.PAGES_LEFT), free + 1 - FEW)
    f.equal("the read", readAt(h, next, 0, FEW * PAGE), 0)
    f.equal(
      "the first wrong byte",
      bytesOf(h).findIndex((byte, at) => byte !== patternAt(at)),
      -1,
    )
    f.isWhole(h)
  },
  "a file in memory that gets the row of a saved one just before pages come for that has only its own"(
    f,
  ) {
    const { volume } = new InMemory(f)
    const { h, core, disk } = volume
    const saved = h.open("/saved", CREATE)
    fillAt(h, saved, 0, FEW * PAGE)
    f.equal("the save", disk.commit(), 0)
    const row = h.world.rowOf("/saved")
    h.world.five.close(saved)
    unlink(h, "/saved")
    // Nobody has the row afterwards. Whoever has asked for pages of the file may be gone, too, but the question is still there.
    f.equal("the save without it", disk.commit(), 0)
    const expect = core.expectPages.bind(core)
    let next = 0
    core.expectPages = (...asked) => {
      core.expectPages = expect
      next = h.open("/memory/next", CREATE)
      fillAt(h, next, 0, FEW * PAGE)
      return expect(...asked)
    }
    const free = h.head(Head.PAGES_LEFT)
    f.equal("the pages", disk.load(row, 0, FEW), 0)
    f.equal("the row", h.world.rowOf("/memory/next"), row)
    f.equal("free pages", h.head(Head.PAGES_LEFT), free - FEW)
    f.equal("the read", readAt(h, next, 0, FEW * PAGE), 0)
    f.equal(
      "the first wrong byte",
      bytesOf(h).findIndex((byte, at) => byte !== patternAt(at)),
      -1,
    )
    f.isWhole(h)
  },
  "whoever reads at any step gets the bytes, or waits"(f) {
    const file = new InMemory(f)
    const { volume } = file
    const reads = new Reads(file)
    volume.whileOthersLook(reads.look, () => file.letGo())
    // Whoever reads a page gives it another chance.
    file.letGo()
    f.equal("pages in the cache", file.here, 0)
    f.isTrue("some were told, and some had to wait", reads.told > 0 && reads.waits > 0)
    const { told } = reads
    volume.whileOthersLook(reads.look, () => volume.disk.load(file.row, 0, PAGES))
    f.isTrue("somebody was told as soon as they were there", reads.told > told)
    file.isWhole("back")
  },
  "whoever is in the middle of a read gets the bytes, or waits, though another file has the page by then"(
    f,
  ) {
    const file = new InMemory(f, FEW)
    const { volume } = file
    const { h, disk } = volume
    const other = h.open("/memory/other", CREATE)
    const reads = new Reads(file)
    let left = 0
    const work = (): void => {
      file.letGo()
      if (file.here === 0) left++
      // Bytes of another file go into the pages that are free now, and each is one that the first file doesn't have there.
      fillAt(h, other, 1, 2 * FEW * PAGE)
      resize(h, other, 0)
    }
    let step = 0
    for (; volume.workAt(step, reads.look, work); step++) disk.load(file.row, 0, FEW)
    f.isTrue(`more than a few steps, and not ${step}`, step > 20)
    f.isTrue("the pages have left", left > 0)
    f.isTrue("some were told, and some had to wait", reads.told > 0 && reads.waits > 0)
    file.isWhole("afterwards")
  },
  "what the browser has no memory for stays in the cache"(f) {
    // Firefox throws a string.
    for (const error of [NO_MEMORY, "out of memory"]) {
      const file = new InMemory(f)
      limitedTo(file, FEW, error)
      file.letGo()
      f.equal(`${error}: pages that have stayed`, file.here, PAGES - FEW)
      file.isRight(String(error))
    }
  },
  "a browser that has no memory is asked once, and again after a while"(f) {
    const MANY = 6 * PAGES
    const file = new InMemory(f, 0)
    // More than one write of a program can bring.
    for (let first = 0; first < MANY; first += PAGES) file.write(first, PAGES)
    const { h, disk } = file.volume
    const browser = limitedTo(file, 0, NO_MEMORY)
    // Each load and each step tries to make room.
    takesPages(h.world, OTHER, h.head(Head.PAGES_LEFT) - FEW)
    const round = (): void => {
      for (let time = 0; time < 3; time++) f.equal("the load", disk.load(file.row, 0, 1), 0)
      disk.step()
    }
    withStoppedTime((pass) => {
      round()
      f.equal("how often it was asked", browser.no, 1)
      pass(A_WHILE)
      round()
      f.equal("how often after a while", browser.no, 2)
      browser.places = MANY
      round()
      f.equal("pages in the cache, when it has some but nobody asks", file.here, MANY)
      pass(A_WHILE)
      round()
      f.equal("pages in the cache, when somebody has asked", file.here, 0)
    })
    file.isRight("afterwards")
  },
  "a browser that has no memory gets lost places back at once"(f) {
    const file = new InMemory(f)
    const { disk } = file.volume
    const browser = limitedTo(file, PAGES, NO_MEMORY)
    withStoppedTime(() => {
      file.letGo()
      file.resize(0)
      file.write(0, PAGES)
      file.letGo()
      f.equal("how often it was asked", browser.no, 1)
      f.equal("pages in the cache, with all places lost", file.here, PAGES)
      ;(disk.memory as MemoryInRust).makeRoom()
      file.letGo()
      f.equal("pages in the cache", file.here, 0)
      f.equal("how often it was asked by then", browser.no, 1)
    })
    file.isRight("afterwards")
  },
  "a lost place is found, though a saved file has the row now and a block with the same number"(f) {
    const file = new InMemory(f, 0)
    const { places, volume } = file
    const { h, disk, at } = volume
    const saved = h.open("/saved", CREATE)
    fillAt(h, saved, 0, PAGE)
    f.equal("the save", disk.commit(), 0)
    file.letGo()
    const row = h.world.rowOf("/saved")
    const block = -h.world.store[at.inode + row * InodeField.WORDS + InodeField.DIRECT]!
    f.isTrue(`its page is only on the disk, and not at ${block}`, block > 0)
    // As a file in memory has left them that had the row before.
    let place = 0
    while (place < block && !places.isFull) place = places.put(row, 0, new Uint8Array(PAGE))
    f.equal("the last place", place, block)
    file.hasNoLostPlace("afterwards")
  },
  "what the disk Worker has no room for stays in the cache, until it has found the places that are lost"(
    f,
  ) {
    const FIRST = 15
    const file = new InMemory(f, FIRST)
    // Each round leaves as many places behind that no file names any more.
    const { limit } = file.places
    let used = 0
    while (used + FIRST <= limit) {
      file.letGo()
      used += FIRST
      f.equal("places in use", file.places.used, used)
      file.resize(0)
      file.write(0, FIRST)
    }
    file.letGo()
    f.equal("places in use, when there are no more", file.places.used, limit)
    f.equal("pages that have stayed", file.here, FIRST - (limit - used))
    file.isRight("in both")
    file.letGo()
    const before = file.here
    f.isTrue("some have stayed again", before > 0)
    ;(file.volume.disk.memory as MemoryInRust).makeRoom()
    f.equal("places in use, without those that are lost", file.places.used, FIRST - before)
    file.letGo()
    f.equal("pages that stay now", file.here, 0)
    file.isRight("afterwards")
  },
  "as many pages come as are free"(f) {
    const file = new InMemory(f)
    const { h, core, disk } = file.volume
    file.letGo()
    takesPages(h.world, OTHER, h.head(Head.PAGES_LEFT) - FEW)
    f.equal("the pages", disk.load(file.row, 0, PAGES), 0)
    f.equal("pages in the cache", file.here, FEW)
    f.equal("free pages", h.head(Head.PAGES_LEFT), 0)
    f.equal("one more", core.expectAside(file.row, FEW, 1), -Errno.NOSPC)
    const again = core.expectAside(file.row, 0, FEW)
    f.equal("those that are there already", Array.isArray(again) && again.length, 0)
    file.isRight("one after the other")
  },
  "nobody loses a page when the disk Worker is gone while pages are on their way"(f) {
    const file = new InMemory(f)
    const { h, core } = file.volume
    const last = h.head(Head.PAGE_HIGH) - 1
    const { aside } = core.letPagesGo(0, last, file.volume.at.pages)
    f.equal("pages that were to leave", aside.length, PAGES)
    // One of them has no file any more.
    file.resize(PAGES - 1)
    endDisk(h.world)
    file.isRight("those that were leaving")

    const other = new InMemory(f)
    const { h: second } = other.volume
    const free = second.head(Head.PAGES_LEFT)
    other.letGo()
    const coming = other.volume.core.expectAside(other.row, 0, PAGES)
    f.equal("pages that were coming", Array.isArray(coming) && coming.length, PAGES)
    endDisk(second.world)
    f.equal("free pages", second.head(Head.PAGES_LEFT), free + PAGES)
    f.isWhole(second)
  },
  "a file says that its pages are lost with the disk Worker, until it has new ones"(f) {
    const makeNew: Readonly<Record<string, (file: InMemory) => void>> = {
      "written once more": (file) => file.write(0, PAGES),
      "empty and written": (file) => {
        file.resize(0)
        file.write(0, FEW)
      },
    }
    for (const [what, make] of Object.entries(makeNew)) {
      const file = new InMemory(f)
      const { h } = file.volume
      file.letGo()
      endDisk(h.world)
      // Nobody waits from here on.
      parking.park = undefined
      f.equal(`${what}: a read before`, readAt(h, file.fd, 0, 1), Errno.IO)
      f.equal(`${what}: a write into a page before`, fillAt(h, file.fd, 1, 1), Errno.IO)
      make(file)
      file.isRight(what)
    }
  },
}

const chosen = coreNamed(process.env.LAB_CORE)
stopClock()
await chooseCore(chosen, coreFile)
await runCases(cases, isLeftOutIn(chosen))

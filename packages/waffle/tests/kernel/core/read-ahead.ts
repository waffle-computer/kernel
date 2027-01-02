/**
 * Reads that go through a file bring more pages with each question to the disk, and reads at any place bring only their own. Nobody
 * gets an error, old bytes or less room because of pages that no read has asked for. In a process of its own:
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/read-ahead.ts [CASE...]`.
 */
import { Open } from "../../../kernel/abi/wire.ts"
import { LOAD_AHEAD } from "../../../kernel/tables/disk.ts"
import { Errno } from "../../../kernel/tables/files.ts"
import { Head, LoadField, LoadState } from "../../../kernel/tables/store.ts"
import { stopClock } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { BadFile, Cold } from "./cold.ts"
import { crowded, FEW_LEFT, firstWrong, markOf } from "./crowded.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { BUFFER, Program } from "./program.ts"
import { open } from "./programs.ts"
import { chooseCore } from "./version.ts"

const PAGE_BYTES = 4096
const [LONG_PAGES, PROGRAM_PAGES] = [16, 3]
/** Enough that only a case about little room has little. */
const CACHE = 2048
/** What a case reads, and some for the maps of its files. */
const PAGES_AND_MORE = 280
const PATH = "/open/long"
/** A question for so many reaches behind the page that is read. */
const MANY = 4
/** What a page has after somebody has changed it. */
const CHANGED = 251

/** A question to the disk: the first page, and how many. */
type Question = readonly [first: number, count: number]

/** A file of which only the disk has the pages, a program that reads it, and what it asks the disk for. */
class Reading {
  readonly cold: Cold
  readonly program: Program
  readonly fd: number
  asked: Question[] = []
  /** How many pages were free at each of these questions. */
  free: number[] = []
  /** Comes once, between the first question for pages that no read wants yet and its answer. */
  whileAhead: ((first: number) => void) | undefined
  constructor(
    private readonly f: Findings,
    readonly pages: number,
    isInMemory = false,
  ) {
    this.cold = new Cold(f, { pages: CACHE }, isInMemory ? 2 * CACHE : undefined)
    const { h } = this.cold
    this.program = new Program(h, PROGRAM_PAGES)
    this.program.onPark = () => this.answers()
    this.fd = this.cold.try(() => open(h, PATH, Open.CREAT))
    for (let page = 0; page < pages; page++) this.writes(page, markOf(page))
    this.forgets()
  }
  private answers(): void {
    const { question, words } = this.cold
    if (words[question + LoadField.STATE] === LoadState.ASKED) {
      this.asked.push([words[question + LoadField.FIRST]!, words[question + LoadField.COUNT]!])
      this.free.push(words[Head.PAGES_LEFT]!)
    }
    const [first, count] = this.asked.at(-1) ?? [0, 0]
    const act = count >= MANY ? this.whileAhead : undefined
    if (act) this.whileAhead = undefined
    act?.(first)
    this.cold.serve()
  }
  forgets(): void {
    this.cold.near.forget()
    this.asked = []
    this.free = []
  }
  writes(page: number, mark: number): void {
    this.program.fill(mark, PAGE_BYTES)
    this.program.list([BUFFER, PAGE_BYTES])
    this.f.equal(`write of page ${page}`, this.program.writeAt(this.fd, page * PAGE_BYTES), 0)
  }
  /** One read, which finds the bytes that `mark` says, or ends before `there` pages. */
  reads(page: number, pages = 1, mark = markOf, there = pages): void {
    const { f, program } = this
    program.list([BUFFER, pages * PAGE_BYTES])
    f.equal(`read of page ${page}`, program.readAt(this.fd, page * PAGE_BYTES), 0)
    f.equal(`its count at page ${page}`, program.moved, there * PAGE_BYTES)
    const wanted = (at: number): number => mark(page + Math.floor(at / PAGE_BYTES))
    f.equal(`its first wrong byte at ${page}`, firstWrong(program, there * PAGE_BYTES, wanted), -1)
  }
  /** Each read of `pages` begins where the one before it has ended. */
  goesThrough(from: number, to: number, pages = 1): void {
    for (let page = from; page < to; page += pages) this.reads(page, pages)
  }
  hasAsked(what: string, wanted: readonly Question[]): void {
    this.f.equal(what, this.asked.join(" "), wanted.join(" "))
  }
  isOver(): void {
    this.f.isWhole(this.cold.h)
  }
}

const inBoth = (name: string, work: (f: Findings, isInMemory: boolean) => void): Cases =>
  Object.fromEntries(
    [false, true].map((isInMemory) => [
      `${name}, ${isInMemory ? "in memory" : "on the disk"}`,
      (f: Findings) => work(f, isInMemory),
    ]),
  )

const cases: Cases = {
  "a program that goes through a file asks for twice as much each time, up to what comes at once"(
    f,
  ) {
    const PAGES = 300
    const reading = new Reading(f, PAGES, true)
    reading.goesThrough(0, PAGES)
    reading.hasAsked("page by page", [
      [0, 1],
      [1, 1],
      [2, 2],
      [4, 4],
      [8, 8],
      [16, 16],
      [32, 32],
      [64, LOAD_AHEAD],
      [128, LOAD_AHEAD],
      [192, LOAD_AHEAD],
      // No more than the file has.
      [256, PAGES - 256],
    ])
    reading.forgets()
    reading.goesThrough(0, PAGES - (PAGES % LONG_PAGES), LONG_PAGES)
    reading.hasAsked("sixteen pages at a time", [
      [0, LONG_PAGES],
      [LONG_PAGES, LONG_PAGES],
      [32, 32],
      [64, LOAD_AHEAD],
      [128, LOAD_AHEAD],
      [192, LOAD_AHEAD],
      [256, PAGES - 256],
    ])
    reading.isOver()
  },
  // An answer ends where the next page isn't behind the last one on the disk, so there are a few questions more.
  "a program that goes through a saved file asks seldom"(f) {
    const PAGES = 300
    const reading = new Reading(f, PAGES)
    for (const [pages, most] of [
      [1, 15],
      [LONG_PAGES, 10],
    ] as const) {
      reading.forgets()
      reading.goesThrough(0, PAGES - (PAGES % pages), pages)
      const { asked } = reading
      f.isTrue(`${asked.length} questions, ${pages} pages at a time`, asked.length <= most)
      f.equal("the most at once", Math.max(...asked.map(([, count]) => count)), LOAD_AHEAD)
    }
    reading.isOver()
  },
  ...inBoth("reads that don't go through a file ask for no page more", (f, isInMemory) => {
    const PAGES = 128
    const reading = new Reading(f, PAGES, isInMemory)
    const alone = (pages: readonly number[]): Question[] => pages.map((page) => [page, 1])
    const look = (what: string, pages: readonly number[]): void => {
      reading.forgets()
      for (const page of pages) reading.reads(page)
      reading.hasAsked(what, alone(pages))
    }
    const all = Array.from({ length: PAGES }, (_, page) => page)
    look(
      "every second page",
      all.filter((page) => page % 2 === 0),
    )
    look("backwards", all.toReversed())
    look("far apart", all.map((page) => (page * 37) % PAGES).slice(0, PAGES / 4))
    // Behind one page in memory, which could be there by accident.
    look("two that follow each other", [5, 6, 40, 41, 90, 91])
    reading.isOver()
  }),
  "two readers of one file don't disturb each other"(f) {
    const [PAGES, HALF] = [256, 128]
    const reading = new Reading(f, PAGES, true)
    for (let page = 0; page < HALF; page++) {
      reading.reads(page)
      reading.reads(HALF + page)
    }
    const [first, second] = [0, HALF].map((from) =>
      reading.asked.filter(([page]) => page >= from && page < from + HALF),
    )
    f.equal("questions of the first", first!.length, 8)
    f.equal("questions of the second", second!.length, 8)
    reading.isOver()
  },
  ...inBoth("the file changes just ahead while pages come", (f, isInMemory) => {
    const PAGES = 40
    const reading = new Reading(f, PAGES, isInMemory)
    const { program, cold } = reading
    const writer = new Program(cold.h, PROGRAM_PAGES)
    writer.onPark = program.onPark
    // One of the pages is written before they come.
    let changed = PAGES
    reading.whileAhead = (first) => {
      changed = first + 1
      writer.fill(CHANGED, PAGE_BYTES)
      writer.list([BUFFER, PAGE_BYTES])
      f.equal("the write", writer.writeAt(reading.fd, changed * PAGE_BYTES), 0)
    }
    const mark = (page: number): number => (page === changed ? CHANGED : markOf(page))
    for (let page = 0; page < PAGES; page++) reading.reads(page, 1, mark)
    f.isTrue("nothing came ahead before the write", changed < PAGES)
    // And now the file ends behind the page that is wanted.
    reading.forgets()
    let end = PAGES
    reading.whileAhead = (first) => {
      end = first + 1
      f.equal("the cut", writer.resize(reading.fd, end * PAGE_BYTES), 0)
    }
    for (let page = 0; page < end; page++) reading.reads(page, 1, mark)
    f.isTrue("nothing came ahead before the cut", end < PAGES)
    reading.reads(end, 1, mark, 0)
    // What was cut off doesn't come back.
    f.equal("the longer file", writer.resize(reading.fd, PAGES * PAGE_BYTES), 0)
    for (let page = end; page < PAGES; page++) reading.reads(page, 1, () => 0)
    reading.isOver()
  }),
  "a page ahead that the disk can't read is nobody's error before it is wanted"(f) {
    const [PAGES, GOOD] = [40, 20]
    const reading = new Reading(f, PAGES)
    const { cold, program } = reading
    reading.goesThrough(0, 7)
    const { file } = cold
    const read = BadFile.prototype.read
    let refused = 0
    // A run of several pages can't be read, as when one of them is damaged. Each alone can, up to one of them.
    file.read = function (into, place) {
      const isRun = into.length > PAGE_BYTES && into.length % PAGE_BYTES === 0
      if (isRun) refused++
      if (isRun) throw new Error("a part of this cannot be read")
      return read.call(this, into, place)
    }
    reading.goesThrough(7, GOOD)
    f.isTrue("no run was refused", refused > 0)
    file.isBad = true
    program.list([BUFFER, PAGE_BYTES])
    f.equal("the page itself", program.readAt(reading.fd, GOOD * PAGE_BYTES), Errno.IO)
    file.isBad = false
    reading.goesThrough(GOOD, PAGES)
    reading.isOver()
  },
  "pages that nobody has asked for take no more than one of sixteen free ones"(f) {
    const [PAGES, LEFT, SHARE] = [256, CACHE / 4 + PAGES_AND_MORE, 16]
    const reading = new Reading(f, PAGES)
    const { cold, program } = reading
    const other = cold.try(() => open(cold.h, "/open/other", Open.CREAT))
    // Nobody saves these, so they can't leave. And there are still enough free ones that nothing else has to.
    program.fill(1, PAGE_BYTES)
    program.list([BUFFER, PAGE_BYTES])
    for (let page = 0; cold.words[Head.PAGES_LEFT]! > LEFT; page++)
      f.equal(`change ${page}`, program.writeAt(other, page * PAGE_BYTES), 0)
    reading.goesThrough(0, PAGES)
    const counts = reading.asked.map(([, count]) => count)
    const isTooMany = (count: number, at: number): boolean =>
      count > Math.max(1, Math.floor(reading.free[at]! / SHARE))
    f.equal("a question for too many", counts.find(isTooMany), undefined)
    f.isTrue(
      "nothing came ahead",
      counts.some((count) => count >= MANY),
    )
    f.isTrue("it asked for as much as with many free ones", Math.max(...counts) < LOAD_AHEAD)
    reading.isOver()
  },
  ...inBoth("with hardly any free page a read takes none for others", (f, isInMemory) => {
    const PAGES = 7
    const all = crowded(f, PAGES, FEW_LEFT, isInMemory)
    const { cold, program, fd } = all
    const { words, question } = cold
    const counts: number[] = []
    const serve = program.onPark
    program.onPark = () => {
      if (cold.isAsked) counts.push(words[question + LoadField.COUNT]!)
      serve()
    }
    for (let page = 0; page < PAGES; page++) {
      program.list([BUFFER, PAGE_BYTES])
      f.equal(`errno at page ${page}`, program.readAt(fd, page * PAGE_BYTES), 0)
      f.equal(
        `first wrong byte of page ${page}`,
        firstWrong(program, PAGE_BYTES, () => markOf(page)),
        -1,
      )
    }
    f.isTrue("nothing had to come", counts.length > 0)
    f.equal("most at once", Math.max(...counts), 1)
    f.isTrue("no page is left", words[Head.PAGES_LEFT]! > 0)
    f.isWhole(cold.h)
  }),
}

stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
await runCases(cases, () => false)

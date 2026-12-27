/**
 * Pages of a file, and those of its map, leave memory and come back from the disk, while programs make the file shorter or write to it.
 * `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/disk-pages.ts [CASE...]`
 */
import type { PagesInRust } from "../../../kernel/core/disk-pages.ts"
import { Making } from "../../../kernel/core/making.ts"
import { NO_CUT } from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { DIRECT_PAGES, Head, InodeField, PAGE_WORDS, PageField } from "../core.ts"
import { cacheOf, stopClock } from "../world.ts"
import { coreNamed } from "./builds.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { atOnce, CREATE, isLeftOutIn, isSaved, PAGE, Volume } from "./disk-volume.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { bytesOf, fillAt, mkdir, parking, readAt, resize } from "./programs.ts"
import { chooseCore } from "./version.ts"

const PATH = "/mapped"
/** The file has so many pages, and all of them are named in a page of its map. */
const PAGES = 3
const placeOf = (page: number): number => (DIRECT_PAGES + page) * PAGE
const SIZE = placeOf(PAGES)
/** One of these pages that is named in the row of the file. */
const DIRECT_PAGE = 4

class Mapped {
  readonly volume = new Volume()
  readonly fd: number
  readonly inode: number
  /** Runs when the pages are read from the disk the next time. */
  private act: (() => void) | undefined
  constructor(readonly f: Findings) {
    const { h, disk, file } = this.volume
    h.world.files.loader = disk.loader
    parking.park = () => disk.serveLoads()
    this.fd = h.open(PATH, CREATE)
    fillAt(h, this.fd, placeOf(0), PAGES * PAGE)
    f.equal("the save before", disk.commit(), 0)
    this.inode = h.look(PATH).ino
    const read = file.read.bind(file)
    const from = this.block * PAGE
    file.read = (into, to) => {
      if (to.at === from) this.interrupt(into.length)
      return read(into, to)
    }
  }
  private interrupt(bytes: number): void {
    const { act } = this
    if (!act) return
    this.act = undefined
    this.f.equal("bytes that are read at once", bytes, PAGES * PAGE)
    act()
  }
  /** Where the first page is on the disk. */
  private get block(): number {
    const { files, at } = this.volume.h.world
    const page = files.w[at.page + this.map * PAGE_WORDS]!
    return files.w[at.pageTable + page * PageField.WORDS + PageField.PLACE]!
  }
  /** Everything that can leaves memory. */
  letGo(): void {
    const { core, at } = this.volume
    // The first time takes away the second chance, and a page of the map can only follow those that it names.
    for (let time = 0; time < 3; time++) core.letPagesGo(0, at.pages, at.pages)
  }
  /** All pages come back. */
  bring(): void {
    const errno = this.volume.disk.load(this.inode, DIRECT_PAGES, PAGES)
    this.f.equal("the pages of the file", errno, 0)
  }
  /** The page of the map is in memory, and no page that it names. */
  get hasOnlyMap(): boolean {
    const { files, at } = this.volume.h.world
    const names = at.page + this.map * PAGE_WORDS
    return this.map > 0 && files.w.subarray(names, names + PAGES).every((place) => place < 0)
  }
  /** Which page of its map the file has in memory, or where one is instead. */
  get map(): number {
    return this.word(InodeField.INDIRECT)
  }
  word(field: number, value?: number): number {
    const { files, at } = this.volume.h.world
    const word = at.inode + this.inode * InodeField.WORDS + field
    if (value !== undefined) files.w[word] = value
    return files.w[word]!
  }
  /** The first byte of a page. This reads `bytes`. */
  read(page: number, bytes = 1): number | undefined {
    const { h } = this.volume
    this.f.equal(`reading page ${page}`, readAt(h, this.fd, placeOf(page), bytes), 0)
    return bytesOf(h)[0]
  }
  /** Reads all pages. Meanwhile somebody makes this call. */
  readWhile(act: () => unknown): void {
    this.act = () => void act()
    this.f.equal("the first page", this.read(0, PAGES * PAGE), 1)
    this.f.isTrue("the pages were read from the disk", this.act === undefined)
    this.f.isWhole(this.volume.h)
  }
  isSaved(): void {
    this.f.isWhole(this.volume.h)
    this.f.equal("the save after", this.volume.disk.commit(), 0)
    isSaved(this.f, this.volume)
  }
}

/** Others read the second page. They only look, and nobody brings them anything. */
class Reads {
  told = 0
  waits = 0
  constructor(private readonly file: Mapped) {
    parking.park = undefined
  }
  readonly look = (h: Hand): void => {
    const { f, fd } = this.file
    const errno = atOnce(h, () => readAt(h, fd, placeOf(1), 1))
    if (errno === undefined) return void this.waits++
    this.told++
    const [got, byte] = [bytesOf(h)[0], 1 + (PAGE % 251)]
    if (errno !== 0 || got !== byte) f.equal(`reading with errno ${errno}`, got, byte)
  }
}

/** The pages of a file that are in memory, in their order in the file. Those of its map are not among them. */
function pagesOf({ h }: Volume, path: string): number[] {
  const { store, at } = h.world
  const row = at.inode + h.world.rowOf(path) * InodeField.WORDS
  const names = at.page + store[row + InodeField.INDIRECT]! * PAGE_WORDS
  const direct = Array.from({ length: DIRECT_PAGES }, (_, i) => store[row + InodeField.DIRECT + i]!)
  return direct.concat(Array.from(store.subarray(names, names + PAGES))).filter((page) => page > 0)
}

const cases: Cases = {
  "a page that is cut off while it is read does not come back"(f) {
    const file = new Mapped(f)
    const { h } = file.volume
    file.letGo()
    file.readWhile(() => resize(h, file.fd, placeOf(2)))
    resize(h, file.fd, SIZE)
    f.equal("the second page", file.read(1), 1 + (PAGE % 251))
    f.equal("the last page", file.read(2), 0)
    file.isSaved()
  },
  "a page that is written while it is read stays as it was written"(f) {
    const file = new Mapped(f)
    const { h } = file.volume
    file.letGo()
    file.readWhile(() => fillAt(h, file.fd, placeOf(1), PAGE))
    f.equal("the second page", file.read(1), 1)
    file.isSaved()
  },
  "what was cut off since the last save stays away, though the tree still has it"(f) {
    const file = new Mapped(f)
    const { h } = file.volume
    file.letGo()
    f.isTrue("the page of the map has left too", file.map < 0)
    resize(h, file.fd, placeOf(1))
    resize(h, file.fd, SIZE)
    f.equal("the first page", file.read(0), 1)
    f.equal("the last page", file.read(2), 0)
    file.isSaved()
  },
  "whoever reads at any step gets the bytes, or waits"(f) {
    const file = new Mapped(f)
    const { volume } = file
    const reads = new Reads(file)
    volume.whileOthersLook(reads.look, () => file.letGo())
    // Whoever reads a page gives it another chance.
    file.letGo()
    f.isTrue("the pages have left", file.map < 0)
    f.isTrue("some were told, and some had to wait", reads.told > 0 && reads.waits > 0)
    const { told } = reads
    volume.whileOthersLook(reads.look, () => file.bring())
    f.isTrue("somebody was told as soon as they were there", reads.told > told)
    f.isWhole(volume.h)
  },
  "whoever is in the middle of a read gets the bytes, or waits"(f) {
    const file = new Mapped(f)
    const { volume } = file
    const reads = new Reads(file)
    const go = (): void => file.letGo()
    const come = (): void => file.bring()
    let step = 0
    for (; volume.workAt(step, reads.look, go); step++)
      if (!volume.workAt(step, reads.look, come)) come()
    f.isTrue(`more than a few steps, and not ${step}`, step > 20)
    f.isTrue("some were told, and some had to wait", reads.told > 0 && reads.waits > 0)
    f.isWhole(volume.h)
  },
  "a page of the map stays while its file is being cut"(f) {
    const file = new Mapped(f)
    // As between two steps of a long cut, when a save has come in between.
    file.word(InodeField.CUT, DIRECT_PAGES + PAGES)
    file.letGo()
    f.isTrue("the page of the map is there, and none that it names", file.hasOnlyMap)
    file.word(InodeField.CUT, NO_CUT)
    file.letGo()
    f.isTrue("and leaves afterwards", file.map < 0)
    f.equal("the last page", file.read(2), 1 + ((2 * PAGE) % 251))
    file.isSaved()
  },
  "pages of a file in memory are only named, and leave once somebody has kept their bytes"(f) {
    const { volume } = new Mapped(f)
    const { h, core, disk, at } = volume
    const path = "/memory/file"
    const pages = SIZE / PAGE
    mkdir(h, "/memory")
    h.world.root.make({ kind: Making.MOUNT, path: "/memory", mode: 0o755, pages: 2 * pages })
    const fd = h.open(path, CREATE)
    fillAt(h, fd, 0, SIZE + PAGE)
    // The page behind these is free then, and still says whose it was.
    resize(h, fd, SIZE)
    readAt(h, fd, DIRECT_PAGE * PAGE, 1)
    const used = pagesOf(volume, path)[DIRECT_PAGE]
    const its = pagesOf(volume, path).toSorted((one, other) => one - other)
    f.equal("pages of the file", its.length, pages)

    const last = h.head(Head.PAGE_HIGH) - 1
    const named = (hand: number, most: number, enough = at.pages): number[] =>
      Array.from(core.letPagesGo(hand, most, enough).aside)
    const others = its.filter((page) => page !== used)
    f.equal("all but the one that was read", named(0, last).join(), others.join())
    f.equal("that one too, the next time", named(0, last).join(), its.join())
    const free = h.head(Head.PAGES_LEFT)
    const first = named(0, last, free + PAGES)
    f.equal("as many as are needed", first.join(), its.slice(0, PAGES).join())
    const hand = first.at(-1)!
    f.equal("those behind them", named(hand, last - hand).join(), its.slice(PAGES).join())
    f.equal("free pages", h.head(Head.PAGES_LEFT), free)
    f.isWhole(h)

    cacheOf<PagesInRust>(disk).letGo(0, last, at.pages)
    f.equal("pages of the file that have stayed", pagesOf(volume, path).join(), "")
    f.equal("free pages afterwards", h.head(Head.PAGES_LEFT), free + pages)
    f.equal("the read", readAt(h, fd, 0, SIZE), 0)
    const bytes = bytesOf(h)
    f.equal("how many bytes", bytes.length, SIZE)
    const wrong = bytes.findIndex((byte, i) => byte !== 1 + (i % 251))
    f.equal("the first wrong byte", wrong, -1)
    f.isWhole(h)
  },
}

const chosen = coreNamed(process.env.LAB_CORE)
stopClock()
await chooseCore(chosen, coreFile)
await runCases(cases, isLeftOutIn(chosen))

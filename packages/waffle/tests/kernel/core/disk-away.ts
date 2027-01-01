/**
 * Tables of the names that are only on the disk. Nobody uses them yet, so each case gives a directory its table itself, and then asks
 * the table, loses it, or loses the disk Worker that was making it.
 * `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/disk-away.ts [CASE...]`
 */
import { AwayInRust } from "../../../kernel/core/disk/away.ts"
import { DiskCore } from "../../../kernel/core/disk/disk.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { Leaving } from "../../../kernel/core/shared-numbers.ts"
import { Errno } from "../../../kernel/tables/files.ts"
import { DISK_OWNER } from "../../../kernel/tables/layout.ts"
import { hashOf, spread } from "../../../kernel/tables/name-hash.ts"
import {
  Absent,
  ANSWER_PAGES,
  AWAY_COOKIE,
  AWAY_EMPTY,
  AWAY_FIRST_PAGE,
  AWAY_FULL,
  AWAY_FULL_OF,
  AWAY_GIVEN_UP,
  AWAY_HASH,
  AWAY_MOST_PAGES,
  AWAY_PLACES,
  AWAY_WORDS,
  DIRECT_PAGES,
  fileAt,
  FIRST_COOKIE,
  Head,
  InodeField as I,
  PAGE_WORDS,
  PageField as P,
} from "../../../kernel/tables/store.ts"
import { endDisk, repair } from "../../../../../lab/combined/core/stops.ts"
import { checkDisk } from "../audit/disk.ts"
import { copyInto, copyOf, differences, restore, type Tables } from "../compared-tables.ts"
import { broken, newWorker, OTHER, stopClock } from "../world.ts"
import { DIRECTORY, Folder, nameOf, shownCookies } from "./away-folder.ts"
import { coreNamed } from "./builds.ts"
import { Dice } from "./dice.ts"
import { atOnce, CREATE, differ, isLeftOutIn, isSaved, lines, PAGE, Volume } from "./disk-volume.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { fillAt, mkdir, rmdir, unlink } from "./programs.ts"
import { chooseCore } from "./version.ts"

/** More than two pages of a table can have. */
const NAMES = 900
const MOST_IN_PAGE = (AWAY_PLACES * AWAY_FULL) / AWAY_FULL_OF
/** So many pages come with the first table beside those with its names: the one with their numbers, and those that are kept for answers. */
const BESIDE = AWAY_FIRST_PAGE + ANSWER_PAGES
/** The longest name has so many bytes. */
const NAME_MAX = 255
/** So many pages have room for the largest table twice. */
const LARGE_CACHE = 4096
/** A quarter of the pages of the usual volume, and as many names as fit into them. */
const LARGE_TABLE = 64
const MANY = LARGE_TABLE * MOST_IN_PAGE

/** Numbers that begin at the last places of every small table, so that a search goes on at the first ones. */
function hashesAtTheEnd(count: number): number[] {
  const hashes: number[] = []
  const mask = AWAY_MOST_PAGES * AWAY_PLACES - 1
  for (let hash = 1; hashes.length < count; hash++)
    if ((spread(hash) & mask) >= mask - 1) hashes.push(hash | 0)
  return hashes
}
/** So many random calls, and after so many of them everything is looked at. */
const STEPS = 2500
const STEPS_TO_LOOK = 250
/** The table of an empty directory beside a plain map. The names are made up, so the disk has none of them. */
class Beside {
  readonly folder: Folder
  /** The hash of each name by its cookie. */
  readonly names = new Map<number, number>()
  private readonly gone: (readonly [cookie: number, hash: number])[] = []
  private readonly hashes: readonly number[]
  private next = FIRST_COOKIE
  made = 0
  constructor(
    private readonly f: Findings,
    private readonly dice: Dice,
  ) {
    this.folder = new Folder(f, 0)
    this.folder.make()
    const some = Array.from({ length: 300 }, () => dice.below(2 ** 32) | 0)
    // Some of them many times, and zero, which is an ordinary hash.
    this.hashes = hashesAtTheEnd(12).concat(0, some)
  }
  private get core(): DiskCore {
    return this.folder.volume.core
  }
  /** Of a hundred of them so many put a name in. */
  steps(adds: number): void {
    for (let step = 1; step <= STEPS; step++) {
      this.step(adds)
      if (step % STEPS_TO_LOOK === 0) this.isRight()
    }
  }
  private step(adds: number): void {
    const choice = this.dice.below(100)
    if (choice < adds) return this.add()
    if (choice < 90) return this.remove()
    this.find(this.dice.of(this.hashes))
  }
  private add(): void {
    const [cookie, hash] = this.someName()
    const { row, file } = this.folder
    this.names.set(cookie, hash)
    this.folder.set(I.COUNT, this.names.size)
    if (this.core.addAway(row, file, hash, cookie)) return
    const places = this.folder.table!.pages.length * AWAY_PLACES
    const used = this.folder.word(I.AWAY_USED)
    this.f.isTrue(
      "a table that refuses a name is full",
      (used + 1) * AWAY_FULL_OF > places * AWAY_FULL,
    )
    this.f.equal("the one that is made anew", this.folder.volume.away.make(row), 0)
    this.made++
    const isHalf = (this.names.size - 1) * 2 <= this.folder.table!.pages.length * AWAY_PLACES
    this.f.isTrue("half of the new one is for more names", isHalf)
    this.f.equal("places in use", this.folder.word(I.AWAY_USED), this.names.size - 1)
    this.f.isTrue("a name has room in a new table", this.core.addAway(row, file, hash, cookie))
  }
  /** A new one, or one that was there before. */
  private someName(): readonly [cookie: number, hash: number] {
    const before = this.dice.rarely(3) ? this.gone.pop() : undefined
    return before ?? [this.next++, this.dice.of(this.hashes)]
  }
  private remove(): void {
    const { row, file } = this.folder
    const cookies = Array.from(this.names.keys())
    const cookie = cookies.length === 0 ? this.next : this.dice.of(cookies)
    const hash = this.names.get(cookie) ?? this.dice.of(this.hashes)
    const isThere = this.names.delete(cookie)
    this.folder.set(I.COUNT, this.names.size)
    this.f.equal(`name ${cookie} comes`, this.core.removeAway(row, file, hash, cookie), isThere)
    this.f.equal(`and once more`, this.core.removeAway(row, file, hash, cookie), false)
    if (isThere) this.gone.push([cookie, hash])
  }
  private find(hash: number): void {
    const wanted = Array.from(this.names).filter(([, other]) => other === hash)
    const found = this.folder.find(hash)
    this.f.equal(`names with hash ${hash}`, found, shownCookies(wanted.map(([cookie]) => cookie)))
  }
  private isRight(): void {
    for (const hash of this.hashes) this.find(hash)
    this.f.isWhole(this.folder.volume.h)
  }
}

/** A table of so many pages without a name, as a larger directory would have it. */
function emptyTable(f: Findings, { h, core }: Volume, path: string, pages: number): void {
  const { store, at } = h.world
  const row = h.look(path).ino
  const first = core.expectAway(pages)
  f.isTrue(`pages for ${path}`, first > 0)
  for (let page = first; page !== 0; page = store[at.pageTable + page * P.WORDS + P.AGAIN]!)
    if (page !== first)
      store.fill(0, at.page + page * PAGE_WORDS, at.page + (page + 1) * PAGE_WORDS)
  f.isTrue(`a table for ${path}`, core.awayThere(row, fileAt(store, at, row), 0))
}

class Lost extends Error {}
/** The disk Worker makes this change, and is lost after so many steps. Answers whether the change was over before. */
function isOver(folder: Folder, tables: Tables, most: number, change: (core: DiskCore) => void) {
  const { kernel, at, tasks } = folder.volume.h.world
  let [left, isLeft] = [Infinity, false]
  const relic = copyOf(tables)
  const step = (): void => {
    if (left-- > 0) return
    // One that throws may still tidy up, and one that is lost doesn't.
    if (!isLeft) copyInto(relic, tables)
    isLeft = true
    throw new Lost()
  }
  const { core } = newWorker(kernel.memory, at, DISK_OWNER, tasks, step).kernel
  const disk = new DiskCore(core as RustCore)
  left = most
  try {
    change(disk)
    return true
  } catch (error) {
    if (!(error instanceof Lost)) throw error
    copyInto(tables, relic)
    return false
  }
}
/** The disk Worker is lost at each step of a change, after which the table has `count` names. */
function losesAtEach(folder: Folder, count: number, change: (core: DiskCore) => void): void {
  const { f, volume } = folder
  const { kernel, at, tasks } = volume.h.world
  const { tables } = volume
  const before = copyOf(tables)
  isOver(folder, tables, Infinity, change)
  const after = copyOf(tables)
  let steps = 0
  for (; ; steps++) {
    restore(tables, before)
    if (isOver(folder, tables, steps, change)) break
    const judge = newWorker(kernel.memory, at, OTHER, tasks)
    repair.with(judge, DISK_OWNER)
    f.equal(`step ${steps}: the lock`, judge.files.lock.holder, 0)
    const isAsBefore = differences(tables, before, true).length === 0
    const isDone = differences(tables, after, true).length === 0
    f.isTrue(`step ${steps}: as before, or done`, isAsBefore || isDone)
    folder.set(I.COUNT, isAsBefore ? folder.word(I.AWAY_COUNT) : count)
    f.equal(`step ${steps}`, lines(broken(judge)), "")
  }
  f.isTrue("it has steps", steps > 3)
  folder.set(I.COUNT, count)
}

const cases: Cases = {
  "random names come and go, and the table says what a plain map says"(f) {
    for (const seed of [1, 2, 3, 4]) {
      const both = new Beside(f, new Dice(seed))
      // It grows, stays as large with other names, and gets empty again.
      for (const adds of [75, 45, 10]) both.steps(adds)
      f.isTrue(`seed ${seed}: the table was made anew`, both.made > 2)
    }
  },
  "a directory whose names are on the disk gets a table of all of them"(f) {
    const folder = new Folder(f, NAMES)
    folder.letPagesGo()
    const { names, free, volume } = folder
    f.equal("names", names.size, NAMES)
    folder.letNamesGo()
    folder.make()
    f.equal("it says so", folder.word(I.ABSENT), Absent.SOME)
    const pages = folder.table!.pages.length
    f.equal("pages of the table", pages, 2 ** Math.ceil(Math.log2(NAMES / MOST_IN_PAGE)))
    f.equal("free pages", folder.free, free - pages - BESIDE)
    folder.isRight("with a table")
    for (const [cookie, hash] of names)
      f.isTrue(`name ${cookie}`, folder.find(hash).split(" ").includes(String(cookie)))
    f.equal("a name that isn't there", folder.find(hashOf(Int32Array.of(0x7a7a7a), 3)), "")
    folder.letPagesGo()
    folder.isRight("after room was made")
    f.equal("free pages then", folder.free, free - pages - BESIDE)
    f.equal("the directory above", folder.letAboveGo(), Leaving.Stays)

    f.equal("the table goes", folder.letTableGo(), Leaving.Gone)
    f.equal("and not twice", folder.letTableGo(), Leaving.NotHere)
    f.equal("nothing is known", folder.word(I.ABSENT), Absent.ALL)
    f.equal("all pages are free", folder.free, free)
    f.equal("the names come back", volume.disk.names.bring(folder.row), 0)
    f.equal("another volume", differ(folder.lines, folder.before), "")
    isSaved(f, volume)
    folder.letNamesGo()
    f.equal("the directory above goes now", folder.letAboveGo(), Leaving.Gone)
  },
  "names of every length are found in a table"(f) {
    const folder = new Folder(f, NAME_MAX, (i) => nameOf(i + 1))
    const { names } = folder
    f.equal("names", names.size, NAME_MAX)
    folder.letNamesGo()
    folder.make()
    for (const [cookie, hash] of names) f.equal(`name ${cookie}`, folder.find(hash), `${cookie}`)
    folder.isRight("with a table")
  },
  "a directory that is whole gets an empty table, and keeps it while it has names in memory"(f) {
    const folder = new Folder(f, 5)
    folder.make()
    f.equal("names in the table", folder.word(I.AWAY_COUNT), 0)
    folder.isRight("with an empty table")
    f.equal("the table stays", folder.letTableGo(), Leaving.Stays)
    folder.isRight("after that")
    f.equal("another volume", differ(folder.lines, folder.before), "")
  },
  "an empty directory loses its table with the next save, and a removed one too"(f) {
    const folder = new Folder(f, 3)
    const { h, disk } = folder.volume
    const { free } = folder
    folder.make()
    for (let i = 0; i < 3; i++) f.equal(`unlink ${i}`, unlink(h, `${DIRECTORY}/${i}`), 0)
    f.equal("before the save the table stays", folder.letTableGo(), Leaving.Stays)
    f.equal("the save", disk.commit(), 0)
    f.equal("no table", folder.word(I.AWAY), 0)
    f.equal("all names are here", folder.word(I.ABSENT), Absent.NONE)
    f.equal("free pages", folder.free, free)
    folder.isRight("the empty one")

    folder.make()
    f.equal("rmdir", rmdir(h, DIRECTORY), 0)
    f.isWhole(h)
    f.equal("the save of that", disk.commit(), 0)
    f.equal("free pages after that", folder.free, free)
    folder.isRight("the removed one")
    isSaved(f, folder.volume)
  },
  "one save frees several removed directories, and their tables have a quarter of the cache"(f) {
    const volume = new Volume(undefined, LARGE_CACHE)
    const { h, disk } = volume
    // Each has a page more, with the numbers of the others. With the first one come those that are kept for answers.
    const tables = [512, 256, 128, 64, 32, 16, 4, 1].map(
      (size) => [`/removed${size}`, size] as const,
    )
    for (const [path] of tables) mkdir(h, path)
    f.equal("the save before", disk.commit(), 0)
    const free = h.head(Head.PAGES_LEFT)
    for (const [path, size] of tables) emptyTable(f, volume, path, size)
    f.equal("a quarter of the cache", free - h.head(Head.PAGES_LEFT), LARGE_CACHE / 4)
    f.isWhole(h)
    for (const [path] of tables) f.equal(path, rmdir(h, path), 0)
    f.isWhole(h)
    f.equal("the save", disk.commit(), 0)
    f.equal("free pages", h.head(Head.PAGES_LEFT), free)
    f.isWhole(h)
    isSaved(f, volume)
  },
  "the largest table takes the place of another one"(f) {
    const volume = new Volume(undefined, LARGE_CACHE)
    const { h, disk } = volume
    mkdir(h, "/largest")
    f.equal("the save before", disk.commit(), 0)
    const free = h.head(Head.PAGES_LEFT)
    for (let time = 1; time <= 2; time++) {
      emptyTable(f, volume, "/largest", AWAY_MOST_PAGES)
      const taken = free - h.head(Head.PAGES_LEFT)
      f.equal(`pages of table ${time}`, taken, AWAY_MOST_PAGES + BESIDE)
      f.isWhole(h)
    }
  },
  "saved pages leave the cache for a table, and changed ones don't"(f) {
    const folder = new Folder(f, NAMES)
    const { h, disk, core } = folder.volume
    folder.letPagesGo()
    const fd = h.open("/filler", CREATE)
    let page = 0
    const fill = (): boolean => atOnce(h, () => fillAt(h, fd, page++ * PAGE, PAGE)) === 0
    // Until the next one would have to wait for the disk. Then some pages are still free, so only a large table finds no room.
    while (fill());
    const { free } = folder
    f.isTrue(`no room for a table in ${free} pages`, free < LARGE_TABLE)
    f.equal("a table beside changed pages", folder.makeFor(MANY), -Errno.NOSPC)
    f.equal("free pages", folder.free, free)
    f.equal("the core says the same", core.expectAway(LARGE_TABLE), -Errno.NOSPC)
    f.isWhole(h)
    f.equal("the save", disk.commit(), 0)
    // That has let many of them go already.
    while (folder.free > LARGE_TABLE) f.isTrue(`page ${page}`, fill())
    f.equal("the next save", disk.commit(), 0)
    f.equal("free pages after it", folder.free, LARGE_TABLE)
    f.equal("a table beside saved pages", folder.makeFor(MANY), 0)
    f.equal("its pages", folder.table?.pages.length, LARGE_TABLE)
    folder.isRight("after the save")
  },
  "there is no table where the disk has other names, or for too many of them"(f) {
    const folder = new Folder(f, 5)
    const { volume } = folder
    folder.letNamesGo()
    const { free } = folder
    const most = AWAY_MOST_PAGES * MOST_IN_PAGE
    for (const [count, errno] of [
      [4, Errno.IO],
      [6, Errno.IO],
      [most + 1, Errno.NOMEM],
    ] as const) {
      folder.set(I.COUNT, count)
      f.equal(`a table for ${count} names`, volume.away.make(folder.row), -errno)
    }
    folder.set(I.COUNT, 5)
    f.equal("free pages", folder.free, free)
    folder.make()
    folder.isRight("in the end")
  },
  "programs take the room again that was made for a table"(f) {
    const folder = new Folder(f, NAMES)
    const { at, core, disk } = folder.volume
    folder.letNamesGo()
    const { free } = folder
    let tries = 0
    const hasRoom = (): boolean => {
      tries++
      folder.w[Head.PAGES_LEFT] = 0
      return true
    }
    const taken = new AwayInRust(core, { w: folder.w, at, index: disk.index }, { hasRoom })
    f.equal("a table", taken.make(folder.row), -Errno.NOSPC)
    f.isTrue("it has tried more than once", tries > 1)
    folder.w[Head.PAGES_LEFT] = free
    folder.isRight("without a table")
  },
  "a file has the row of the directory when it is the table's turn"(f) {
    const folder = new Folder(f, 5)
    const { h, disk, away } = folder.volume
    for (let i = 0; i < 5; i++) f.equal(`unlink ${i}`, unlink(h, `${DIRECTORY}/${i}`), 0)
    f.equal("rmdir", rmdir(h, DIRECTORY), 0)
    f.equal("the save", disk.commit(), 0)
    // The rows of the files that were in it are free too, and one of those can come first. In a used row a file has another number.
    const paths = Array.from({ length: 10 }, (_, i) => `/file${i}`)
    const path = paths.find((each) => {
      h.world.five.close(h.open(each, CREATE))
      return h.world.rowOf(each) === folder.row
    })
    if (path === undefined) return f.equal("a file with its row", path, "any")
    f.equal("writing", fillAt(h, h.open(path, { write: true }), 0, DIRECT_PAGES * PAGE), 0)
    const { free } = folder
    const page = folder.word(I.ABSENT)
    // Any page can be its first one, also those with the numbers that mean something for a directory.
    for (const first of [page, Absent.ALL, Absent.SOME]) {
      folder.set(I.ABSENT, first)
      f.equal(`nobody needs a table, page ${first}`, away.make(folder.row), 0)
    }
    folder.set(I.ABSENT, page)
    f.equal("free pages", folder.free, free)
    f.isWhole(h)
  },
  "the directory is gone when its table is full"(f) {
    const folder = new Folder(f, 5)
    const { core } = folder.volume
    folder.letNamesGo()
    const { free } = folder
    const { awayThere } = core
    core.awayThere = (row, file, names) => awayThere.call(core, row, file + 1, names)
    f.equal("nobody needs it", folder.volume.away.make(folder.row), 0)
    f.equal("free pages", folder.free, free)
    f.equal("nothing is known", folder.word(I.ABSENT), Absent.ALL)
    f.isWhole(folder.volume.h)
  },
  "the disk Worker is lost while it fills a table"(f) {
    const folder = new Folder(f, NAMES)
    folder.letNamesGo()
    const { free } = folder
    f.isTrue("pages for a table", folder.volume.core.expectAway(4) > 0)
    f.equal("they are taken", folder.free, free - 4 - BESIDE)
    f.isWhole(folder.volume.h)
    endDisk(folder.volume.h.world)
    f.equal("they are free", folder.free, free)
    f.isWhole(folder.volume.h)
  },
  "the checks say what is wrong with a table"(f) {
    for (const { said, harm, isWhole = false } of HARMS) {
      const folder = new Folder(f, 7)
      if (!isWhole) folder.letNamesGo()
      folder.make()
      folder.isRight(`before "${said}"`)
      harm(folder)
      const { files } = folder.volume.h.world
      const wrong = broken(folder.volume.h.world).concat(checkDisk(files, folder.volume.disk))
      f.isTrue(`nobody says "${said}", but: ${wrong.join("; ")}`, lines(wrong).includes(said))
    }
  },
  "a removed directory keeps its table when the disk is lost"(f) {
    const folder = new Folder(f, 0)
    const { h } = folder.volume
    folder.make()
    endDisk(h.world)
    f.equal("rmdir", rmdir(h, DIRECTORY), 0)
    f.isWhole(h)
  },
  "the disk Worker is lost at any step while a name comes or goes"(f) {
    const folder = new Folder(f, 5)
    const { names } = folder
    folder.letNamesGo()
    folder.make()
    const { row, file } = folder
    const [[cookie, hash]] = Array.from(names) as [[number, number]]
    losesAtEach(folder, 4, (core) => {
      f.isTrue("it comes", core.removeAway(row, file, hash, cookie))
    })
    losesAtEach(folder, 5, (core) => {
      f.isTrue("it goes", core.addAway(row, file, hash, cookie))
    })
  },
}

/** A table of another directory is changed in one way, and then this is what the checks have to say. */
interface Harm {
  readonly said: string
  harm(folder: Folder): void
  /** In a directory that has its names in memory too, with an empty table. */
  readonly isWhole?: boolean
}
const moreOf = (folder: Folder, field: I): void => folder.set(field, folder.word(field) + 1)
/** The words of the first name in the table. */
function firstOf({ w, places }: Folder): { place: number; hash: number; cookie: number } {
  const place = places[0]!
  return { place, hash: w[place + AWAY_HASH]!, cookie: w[place + AWAY_COOKIE]! }
}
/** An empty place behind one that has a name. */
function emptyBehind({ w }: Folder, from: number): number {
  let place = from
  while (w[place + AWAY_COOKIE] !== AWAY_EMPTY) place += AWAY_WORDS
  return place
}
const numbersOf = (folder: Folder): number =>
  folder.volume.at.page + folder.word(I.AWAY) * PAGE_WORDS
/** A name is removed, and then the table has it. */
function removeAndKeep(folder: Folder): void {
  const { row, file, volume, names } = folder
  folder.f.equal("unlink", unlink(volume.h, `${DIRECTORY}/0`), 0)
  for (const cookie of folder.names.keys()) names.delete(cookie)
  const [[cookie, hash]] = Array.from(names) as [[number, number]]
  folder.f.isTrue("it is in the table", volume.core.addAway(row, file, hash, cookie))
}
const HARMS: readonly Harm[] = [
  { said: "counts 8 names, has 7", harm: (folder) => moreOf(folder, I.AWAY_COUNT) },
  { said: "counts 8 places in use, has 7", harm: (folder) => moreOf(folder, I.AWAY_USED) },
  { said: "has a table, and says 1", harm: (folder) => folder.set(I.ABSENT, Absent.ALL) },
  { said: "has no table, and says 2", harm: (folder) => folder.set(I.AWAY, 0) },
  { said: "has a broken table", harm: (folder) => void (folder.w[numbersOf(folder)] = 3) },
  {
    said: "has no table, and counts names in it",
    harm(folder) {
      folder.letTableGo()
      folder.set(I.AWAY_USED, 1)
    },
  },
  {
    said: "is in the table twice",
    harm(folder) {
      const { place, hash, cookie } = firstOf(folder)
      folder.w.set([hash, cookie], emptyBehind(folder, place))
    },
  },
  {
    said: "nobody finds name",
    harm(folder) {
      const { place, hash, cookie } = firstOf(folder)
      folder.w.set([0, AWAY_EMPTY], place)
      folder.w.set([hash, cookie], emptyBehind(folder, place + AWAY_WORDS))
    },
  },
  {
    said: "has cookie -2",
    harm: (folder) => void (folder.w[firstOf(folder).place + AWAY_COOKIE] = -2),
  },
  {
    said: "has another hash",
    harm: (folder) => void folder.w[firstOf(folder).place + AWAY_HASH]!++,
  },
  {
    said: "and nobody knows of it",
    harm: (folder) => void (folder.w[firstOf(folder).place + AWAY_COOKIE] = AWAY_GIVEN_UP),
  },
  {
    said: "is in the table and not on the disk",
    harm: ({ w, places }) => void (w[places[0]! + AWAY_COOKIE] = 2 ** 30),
  },
  { said: "is removed and can come back", isWhole: true, harm: removeAndKeep },
  {
    said: "is in the table and not on the disk",
    isWhole: true,
    harm(folder) {
      removeAndKeep(folder)
      folder.f.equal("the save", folder.volume.disk.commit(), 0)
    },
  },
  {
    said: "is in memory and in the table",
    isWhole: true,
    harm(folder) {
      const [[cookie, hash]] = Array.from(folder.names) as [[number, number]]
      folder.volume.core.addAway(folder.row, folder.file, hash, cookie)
    },
  },
]

const chosen = coreNamed(process.env.LAB_CORE)
stopClock()
await chooseCore(chosen, coreFile)
await runCases(cases, isLeftOutIn(chosen))

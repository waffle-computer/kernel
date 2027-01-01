/**
 * Tables of the names that are only on the disk, their pages and the names that move in and out.
 * `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/disk-away.ts [CASE...]`
 */
import type { NamesInRust } from "../../../kernel/core/disk/names.ts"
import { AwayInRust } from "../../../kernel/core/disk/away.ts"
import { Leaving } from "../../../kernel/core/shared-numbers.ts"
import { Errno } from "../../../kernel/tables/files.ts"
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
  Head,
  LOAD_HASH,
  InodeField as I,
  PAGE_WORDS,
  PageField as P,
} from "../../../kernel/tables/store.ts"
import { endDisk } from "../../../../../lab/combined/core/stops.ts"
import { checkDisk } from "../audit/disk.ts"
import { broken, stopClock } from "../world.ts"
import { DIRECTORY, Folder, nameOf } from "./away-folder.ts"
import { coreNamed } from "./builds.ts"
import { Dice } from "./dice.ts"
import { atOnce, CREATE, differ, isLeftOutIn, isSaved, lines, PAGE, Volume } from "./disk-volume.ts"
import { pressureCases } from "./disk-name-pressure.ts"
import { neighbourCases } from "./disk-neighbours.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { fillAt, mkdir, rmdir, stat, unlink } from "./programs.ts"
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

const FIRST = { entry: 0, cookie: 0 }
const ONE = { inodes: 1, entries: 1 }
/** Compare the actual moves with a map of the cookies that should still be on disk. */
function moveRandomly(folder: Folder, dice: Dice, neighbours: number): void {
  const { f, volume, row, file, names } = folder
  folder.letNamesGo()
  folder.make()
  let next = FIRST
  let last: number | undefined
  let hadBatch = false
  for (let step = 0; step < 2500; step++) {
    if (dice.rarely(2) && names.size > 0) {
      const cookie = dice.of(Array.from(names.keys()))
      f.equal("a name comes", volume.disk.names.bring(row, LOAD_HASH, names.get(cookie)!), 0)
      last = takeBatch(names, cookie, last === cookie - 1 ? neighbours : 0)
      hadBatch ||= last !== cookie
    } else {
      const before = folder.names
      const result = volume.core.letSomeGo(row, file, 0, next, 0, 1, ONE)
      next = result.next
      const after = folder.names
      rememberGone(names, before, after)
    }
    if (step % 250 === 0) compareWith(folder, names)
  }
  compareWith(folder, names)
  if (neighbours > 0) f.isTrue("names came in batches", hadBatch)
}
/** All names in this fixture have distinct hashes and consecutive cookies.
 * There is room for the whole batch. Skip any names already in memory. */
function takeBatch(names: Map<number, number>, cookie: number, more: number): number {
  let last = cookie
  for (let i = cookie; i <= cookie + more; i++) if (names.delete(i)) last = i
  return last
}
function rememberGone(
  names: Map<number, number>,
  before: Map<number, number>,
  after: Map<number, number>,
): void {
  for (const [cookie, hash] of before) if (!after.has(cookie)) names.set(cookie, hash)
}
function compareWith(folder: Folder, names: Map<number, number>): void {
  const table = folder.table!
  folder.f.equal("entries", table.names.size, names.size)
  for (const [cookie, hash] of names)
    folder.f.equal(`cookie ${cookie}`, table.names.get(cookie), hash)
  folder.isRight("after moving names")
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

const cases: Cases = {
  ...neighbourCases,
  ...pressureCases,
  "random names come and go, and the table says what a plain map says"(f) {
    for (const seed of [1, 2, 3, 4]) {
      const volume = new Volume(undefined, undefined, { neighbours: 0 })
      moveRandomly(new Folder(f, NAMES, String, volume), new Dice(seed), 0)
    }
  },
  "random names come and go with read-ahead on 256 rows"(f) {
    for (const seed of [1, 2, 3, 4])
      moveRandomly(new Folder(f, 80, String, new Volume(256)), new Dice(seed), 4)
  },
  "a removed name with the same hash as a saved one stays removed"(f) {
    // These collide. Let only the first one leave, then remove the other without saving.
    const paths = ["n32697", "n1028031"]
    const folder = new Folder(f, 2, (i) => paths[i]!)
    const { volume, row, file } = folder
    const [first, other] = Array.from(folder.names.values())
    f.equal("same hash", first, other)
    folder.make()
    const moved = volume.core.letSomeGo(row, file, 0, FIRST, 0, 1, ONE)
    f.equal("one leaves", moved.made.entries, 1)
    f.equal("the twin goes", unlink(volume.h, `${DIRECTORY}/${paths[1]}`), 0)
    f.equal("one comes", volume.disk.names.bring(row, LOAD_HASH, first!), 0)
    f.equal("here", stat(volume.h, `${DIRECTORY}/${paths[0]}`), 0)
    f.equal("gone", stat(volume.h, `${DIRECTORY}/${paths[1]}`), Errno.NOENT)
    folder.isRight("before the save")
    f.equal("save", volume.disk.commit(), 0)
    folder.isRight("after the save")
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
    f.equal("a second request", volume.disk.names.bring(folder.row), 0)
    f.equal("still only on disk", folder.word(I.AWAY_COUNT), NAMES)
    f.equal(
      "no whole directory is coming",
      volume.core.expectNames(folder.row, folder.file, { inodes: 0, entries: 0 }),
      0,
    )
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
  "a table under pressure gives back its names in bounded parts before its pages"(f) {
    const volume = new Volume(128, 128, { atOnce: 2, tablePagesLimit: 2 })
    const folder = new Folder(f, 11, String, volume)
    const { core, h, disk } = volume
    const { room } = disk.names as NamesInRust
    mkdir(h, "/next")
    f.equal("the save", disk.commit(), 0)
    const next = h.look("/next").ino
    const file = fileAt(folder.w, volume.at, next)
    f.equal("the first table", room.table(folder.row, folder.file, 0), 0)
    const { letSomeGo } = core
    let parts = 0
    core.letSomeGo = (...args) => {
      const result = letSomeGo.call(core, ...args)
      f.isTrue("at most two names left together", result.made.inodes <= 2)
      parts++
      return result
    }
    f.equal("the next table", room.table(next, file, next), 0)
    core.letSomeGo = letSomeGo
    f.isTrue("several holds", parts >= 5)
    f.equal("the first table has gone", folder.word(I.ABSENT), Absent.ALL)
    folder.isRight("between tables")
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
  "after the disk is lost a name that is away fails without waiting"(f) {
    const folder = new Folder(f, 2)
    folder.letNamesGo()
    folder.make()
    const { h } = folder.volume
    endDisk(h.world)
    f.equal(
      "only on disk",
      atOnce(h, () => stat(h, `${DIRECTORY}/0`)),
      Errno.IO,
    )
    f.equal(
      "not on disk",
      atOnce(h, () => stat(h, `${DIRECTORY}/absent`)),
      Errno.NOENT,
    )
    f.isWhole(h)
  },
}

/** Plant a duplicate in the empty table of a whole directory, for the audit alone. */
function duplicate(folder: Folder, hash: number, cookie: number): void {
  const first = folder.table!.pages[0]!
  const place =
    folder.volume.at.page + first * PAGE_WORDS + (spread(hash) & (AWAY_PLACES - 1)) * AWAY_WORDS
  folder.w.set([hash, cookie], place)
  moreOf(folder, I.AWAY_COUNT)
  moreOf(folder, I.AWAY_USED)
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
  const { volume, names } = folder
  folder.f.equal("unlink", unlink(volume.h, `${DIRECTORY}/0`), 0)
  for (const cookie of folder.names.keys()) names.delete(cookie)
  const [[cookie, hash]] = Array.from(names) as [[number, number]]
  duplicate(folder, hash, cookie)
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
      duplicate(folder, hash, cookie)
    },
  },
]

const chosen = coreNamed(process.env.LAB_CORE)
stopClock()
await chooseCore(chosen, coreFile)
await runCases(cases, isLeftOutIn(chosen))

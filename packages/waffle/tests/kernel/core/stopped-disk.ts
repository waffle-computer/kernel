/** What the disk Worker does in the tables, for `stopped.ts`, which ends it at each of the steps. Only with the core in Rust. */
import { setProcessWord } from "../processes.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { Stop } from "../../../../../lab/combined/core/stops.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { DiskCore, type PagesExpected } from "../../../kernel/core/disk/disk.ts"
import { Making } from "../../../kernel/core/making.ts"
import { putGiven, rowsOf } from "../../../kernel/core/disk/names.ts"
import type { SavedEntry } from "../../../store/disk/saved-names.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { Leaving } from "../../../kernel/core/shared-numbers.ts"
import {
  AWAY_COOKIE,
  AWAY_FIRST_PAGE,
  AWAY_HASH,
  AWAY_WORDS,
  COLD_MAP,
  DIRECT_PAGES,
  DiskState,
  fileAt,
  FIRST_COOKIE,
  InodeField,
  NAME_LENGTH,
  PAGE,
  PAGE_WORDS,
  PageField,
  Head,
} from "../../../kernel/tables/store.ts"
import { eachRecord, Saved, SavedName } from "../../../store/log/records.ts"
import type { Copy } from "../../../kernel/tables/disk.ts"
import { hashOf, spread } from "../../../kernel/tables/name-hash.ts"
import { DISK_OWNER, P } from "../../../kernel/tables/layout.ts"
import { FIRST_PROCESS_LOAD } from "../../../kernel/tables/memory.ts"
import type { Tables } from "../compared-tables.ts"
import { LONG, newWorker, OTHER, type World } from "../world.ts"
import { entriesOf as shownAs } from "./listed-names.ts"
import {
  fillAt,
  link,
  mkdir,
  read,
  rename,
  resize,
  rmdir,
  symlink,
  unlink,
  waits,
} from "./programs.ts"

const CREATE = { flags: Open.CREAT, write: true } as const
/** Longer than what one row of a name holds. */
const TARGET = `/${LONG}`.repeat(3)
/** Any place will do, but none has 0. */
const FIRST_PLACE = 5
const NO_LISTS = { list: () => {} }

const coreOf = ({ kernel }: World): DiskCore => new DiskCore(kernel.core as RustCore)
/** Another one with the number of the disk Worker, for what comes before the call. */
function beside({ world: { kernel, at, tasks } }: Hand): DiskCore {
  return coreOf(newWorker(kernel.memory, at, DISK_OWNER, tasks))
}
/** Takes all that has changed. Answers the pages, and calls `use` with the records. */
function takeAll(disk: DiskCore, use: (records: Int32Array) => void = () => {}): Copy[] {
  for (let count = 0; ; count++) {
    const { records, isLast } = disk.takePart(count, NO_LISTS)
    use(records)
    if (isLast) return disk.frozen()
  }
}
const placesFor = (copies: readonly Copy[]): Int32Array =>
  Int32Array.from(copies, (_, i) => FIRST_PLACE + i)
/** As right after a save. */
function saveBefore(h: Hand): void {
  const disk = beside(h)
  const copies = takeAll(disk)
  disk.settle(copies, placesFor(copies))
  h.world.files.w[Head.COMMITTING] = 0
}
/** One of each kind that a save writes down in its own way. */
function changeSome(h: Hand): void {
  const long = h.open(`/open/${LONG}2`, CREATE)
  fillAt(h, long, 0, 3 * PAGE)
  // The last two pages are still on the list for the disk, and no file has them.
  resize(h, long, PAGE)
  symlink(h, TARGET, "/open/far")
  mkdir(h, "/open/more")
  rename(h, "/open/a", "/open/more/a")
  link(h, "/open/b", "/open/b2")
  // The disk has these, and they are gone.
  unlink(h, "/home/u/file")
  rmdir(h, "/open/gone")
  // The disk has never heard of this one.
  h.open("/open/short", CREATE)
  unlink(h, "/open/short")
}
function changedSinceSave(h: Hand): void {
  mkdir(h, "/open/gone")
  saveBefore(h)
  changeSome(h)
}

/** The pages that are being written while the call comes. */
let copies: readonly Copy[] = []
/** Some are being written, and the file has no use for one of them any more. */
function beingWritten(h: Hand): void {
  saveBefore(h)
  const fd = h.open("/open/a", { write: true })
  fillAt(h, fd, 0, 3 * PAGE)
  copies = takeAll(beside(h))
  resize(h, fd, PAGE)
}
/** A file with three pages behind those that its row names, so a page of its map names them. */
const MAPPED = "/open/mapped"
const PAGES = 3
interface Mapped {
  readonly fd: number
  readonly inode: number
  /** The page of memory that names the others, and these. */
  readonly map: number
  readonly pages: readonly number[]
}
function savedMapped(h: Hand): Mapped {
  const { w, at } = h.world.files
  const fd = h.open(MAPPED, CREATE)
  fillAt(h, fd, DIRECT_PAGES * PAGE, PAGES * PAGE)
  saveBefore(h)
  // Nobody has used a page since the last look.
  for (let page = 0; page < at.pages; page++)
    w[at.pageTable + page * PageField.WORDS + PageField.USED] = 0
  const inode = h.look(MAPPED).ino
  const map = w[at.inode + inode * InodeField.WORDS + InodeField.INDIRECT]!
  const names = at.page + map * PAGE_WORDS
  return { fd, inode, map, pages: Array.from(w.subarray(names, names + PAGES)) }
}
/** The page `page`, and up to `most` in all. */
const letGo = (disk: DiskCore, h: Hand, page: number, most = 1): unknown =>
  disk.letPagesGo(page - 1, most, h.world.at.pages)
/** The three pages have left memory. */
function onDisk(h: Hand): Mapped {
  const file = savedMapped(h)
  for (const page of file.pages) letGo(beside(h), h, page)
  return file
}
let mapped: Mapped
let expected: PagesExpected
function expects(disk: DiskCore, count: number): PagesExpected {
  const pages = disk.expectPages(mapped.inode, DIRECT_PAGES, PAGES)
  if (typeof pages === "number" || pages.pages.length !== count)
    throw new Error(`not ${count} pages to read`)
  return pages
}
/** Somebody reads the pages, and the file has lost the last one meanwhile. */
function beingRead(h: Hand): void {
  mapped = onDisk(h)
  expected = expects(beside(h), PAGES)
  resize(h, mapped.fd, (DIRECT_PAGES + PAGES - 1) * PAGE)
}
/** The page that names them has left too, and somebody looks into the tree for it. */
function mapBeingRead(h: Hand): void {
  mapped = onDisk(h)
  letGo(beside(h), h, mapped.map)
  expected = expects(beside(h), 0)
}
/** What the tree would say: three places in a row. */
const entriesOf = (from: number): Int32Array =>
  Int32Array.from({ length: PAGE_WORDS }, (_, i) => (i < PAGES ? -(from + i) : 0))

/** A directory with one of each kind that comes back in its own way. */
const COLD = "/open/cold"
interface Cold {
  readonly inode: number
  readonly file: number
  /** What the tree has of it. */
  readonly names: readonly SavedEntry[]
  /** The rows of files that stay in memory, by the file. */
  readonly here: ReadonlyMap<number, number>
}
function fillCold(h: Hand): void {
  const make = (path: string, from: number, bytes: number): void => {
    const fd = h.open(path, CREATE)
    fillAt(h, fd, from, bytes)
    h.world.five.close(fd)
  }
  mkdir(h, COLD)
  make(`${COLD}/short`, 0, 2 * PAGE)
  make(`${COLD}/mapped`, DIRECT_PAGES * PAGE, PAGES * PAGE)
  symlink(h, TARGET, `${COLD}/${LONG}`)
  mkdir(h, `${COLD}/empty`)
  // Both names of one file are here, and one of another is elsewhere.
  make(`${COLD}/one`, 0, PAGE)
  link(h, `${COLD}/one`, `${COLD}/two`)
  make(`${COLD}/here`, DIRECT_PAGES * PAGE, PAGE)
  link(h, `${COLD}/here`, ELSEWHERE)
}
/** What a save has written down of the names in a directory, as somebody would read it from the tree. */
function namesOf(
  directory: number,
  records: readonly Int32Array[],
  copies: readonly Copy[],
): SavedEntry[] {
  const inodes = new Map<number, Int32Array>()
  const texts = new Map<number, Int32Array>()
  const names: Omit<SavedEntry, "inode" | "places" | "text">[] = []
  const nothing = (): void => {}
  for (const part of records)
    eachRecord(part, {
      drop: nothing,
      unname: nothing,
      placed: nothing,
      inode(file, _, words, at, length) {
        const inode = new Int32Array(Saved.WORDS)
        inode.set(words.subarray(at, at + length))
        inodes.set(file, inode)
      },
      text: (file, words, at, length) => void texts.set(file, words.slice(at, at + length)),
      name(above, cookie, words, at, length) {
        if (above !== directory) return
        names.push({
          file: words[at + SavedName.CHILD]!,
          cookie,
          length: words[at + SavedName.LENGTH]! & NAME_LENGTH,
          name: words.slice(at + SavedName.NAME, at + length),
        })
      },
    })
  const placesOf = (file: number): Int32Array => {
    const places = new Int32Array(DIRECT_PAGES)
    for (const [i, { file: of, index }] of copies.entries())
      if (of === file && index < DIRECT_PAGES) places[index] = -(FIRST_PLACE + i)
    return places
  }
  return names
    .toSorted((one, other) => one.cookie - other.cookie)
    .map((name) => ({
      ...name,
      inode: inodes.get(name.file)!,
      places: placesOf(name.file),
      text: texts.get(name.file) ?? new Int32Array(0),
    }))
}
function savedCold(h: Hand): Cold {
  fillCold(h)
  const disk = beside(h)
  const records: Int32Array[] = []
  const copies = takeAll(disk, (part) => void records.push(part))
  disk.settle(copies, placesFor(copies))
  const { w, at } = h.world.files
  w[Head.COMMITTING] = 0
  const inode = h.look(COLD).ino
  const file = fileAt(w, at, inode)
  const other = h.look(ELSEWHERE).ino
  const here = new Map([[fileAt(w, at, other), other]])
  return { inode, file, names: namesOf(file, records, copies), here }
}
function expect(what: string, got: unknown, want: unknown): void {
  if (got !== want) throw new Error(`${what}: ${String(got)} instead of ${String(want)}`)
}
const goes = (disk: DiskCore, { inode, file }: Cold, leaving: number): void => {
  expect("its names", disk.letNamesGo(inode, file, 0).leaving, leaving)
}
/** It is only on the disk. */
function awayCold(h: Hand): Cold {
  const directory = savedCold(h)
  goes(beside(h), directory, Leaving.Gone)
  return directory
}
/** A file with a name in that directory, and another one outside. */
const ELSEWHERE = "/open/elsewhere"
let shared: Pick<Cold, "inode" | "file">
/** Only its name outside is in memory. */
function awayShared(h: Hand): void {
  cold = awayCold(h)
  const { w, at } = h.world.files
  const inode = h.look(ELSEWHERE).ino
  shared = { inode, file: fileAt(w, at, inode) }
}
/** It has lost that one too, and the disk knows. */
function awayLoose(h: Hand): void {
  awayShared(h)
  unlink(h, ELSEWHERE)
  saveBefore(h)
}
/** As `NamesInRust` does it, where all of them have room at once but for a file that comes twice. Answers whether they are there. */
function comes(disk: DiskCore, { inode, file, names, here }: Cold, asFor = file): boolean {
  const rows = new Map(here)
  const room = { inodes: names.length, entries: names.reduce((sum, name) => sum + rowsOf(name), 0) }
  expect("names to come", disk.expectNames(inode, file, room), 1)
  for (const name of names) {
    putGiven(disk.stage, 0, name, rows.get(name.file) ?? 0)
    expect("room for a name", disk.putNames(inode, 1), 0)
    rows.set(name.file, disk.stage[0]!)
  }
  return disk.namesThere(inode, asFor)
}
let cold: Cold

/** The names of that directory are only on the disk, and the pages for a table of them are filled. */
function tableFilled(h: Hand): void {
  cold = awayCold(h)
  fillTable(h, beside(h))
}
/** One page has room for all of them. */
function fillTable(h: Hand, disk: DiskCore): void {
  const { w, at } = h.world.files
  const numbers = at.page + disk.expectAway(1) * PAGE_WORDS
  const first = at.page + w[numbers + AWAY_FIRST_PAGE]! * PAGE_WORDS
  w.fill(0, first, first + PAGE_WORDS)
  const mask = PAGE_WORDS / AWAY_WORDS - 1
  for (const { name, length, cookie } of cold.names) {
    let place = spread(hashOf(name, length)) & mask
    while (w[first + place * AWAY_WORDS + AWAY_COOKIE] !== 0) place = (place + 1) & mask
    w[first + place * AWAY_WORDS + AWAY_HASH] = hashOf(name, length)
    w[first + place * AWAY_WORDS + AWAY_COOKIE] = cookie
  }
}
const isTable = (disk: DiskCore): void => {
  const { inode, file, names } = cold
  expect("the table is there", disk.awayThere(inode, file, names.length), true)
}
function withTable(h: Hand): void {
  tableFilled(h)
  isTable(beside(h))
}

const FIRST_NAME = { entry: 0, cookie: 0 }
function singleName(disk: DiskCore, index = 0): void {
  const { inode, file, names, here } = cold
  const name = names[index]!
  putGiven(disk.stage, 0, name, here.get(name.file) ?? 0)
  expect("a name comes", disk.putOneName(inode, file, FIRST_NAME) > 0, true)
}

/** The question of the first process. It waits for nothing, so whatever it gets is over at once. */
const ASKED = FIRST_PROCESS_LOAD
/** What a listing shows, in two pages. */
const ENTRIES = shownAs(
  Array.from({ length: 50 }, (_, i) => ({ cookie: FIRST_COOKIE + i, file: 1, name: LONG })),
)

/** The first process waits for a page of its file that only the disk has. */
export function awaitDisk(h: Hand): void {
  const { files, by } = h.world
  h.open("/open/a", { write: true })
  // It has no page of before, which nobody would free.
  for (const size of [0, 2 * PAGE]) by.truncate(h.task, 0, size)
  const row = files.at.inode + h.look("/open/a").ino * InodeField.WORDS
  files.w[row + InodeField.DIRECT] = COLD_MAP
  waits(() => read(h, 0, 100))
}

const IN_MEMORY = "/open/memory"
/** Pages of a file in memory, and those of them that are on their way out of the cache or into it. */
let leaving: Int32Array
function inMemory(h: Hand): number {
  mkdir(h, IN_MEMORY)
  h.world.root.make({ kind: Making.MOUNT, path: IN_MEMORY, mode: 0o755, pages: 2 * PAGES })
  const fd = h.open(`${IN_MEMORY}/file`, CREATE)
  fillAt(h, fd, 0, PAGES * PAGE)
  return fd
}
const inodeInMemory = (h: Hand): number => h.world.rowOf(`${IN_MEMORY}/file`)
/** All of them are to leave. Those of files that the disk has may leave with them. */
const leaves = (disk: DiskCore, h: Hand): Int32Array =>
  disk.letPagesGo(0, h.head(Head.PAGE_HIGH) - 1, h.world.at.pages).aside
/** Somebody copies the bytes of all of them, and the file has lost the last one meanwhile. */
function beingCopied(h: Hand): void {
  const fd = inMemory(h)
  leaving = leaves(beside(h), h)
  expect("pages that are to leave", leaving.length, PAGES)
  resize(h, fd, (PAGES - 1) * PAGE)
}
function awayInMemory(h: Hand): number {
  const fd = inMemory(h)
  const disk = beside(h)
  disk.settleAside(placesOf(leaves(disk, h)))
  return fd
}
const placesOf = (pages: Int32Array): Int32Array => pages.map((_, i) => FIRST_PLACE + i)
const comesBack = (disk: DiskCore, h: Hand): void => {
  const pages = disk.expectAside(inodeInMemory(h), 0, PAGES)
  expect("pages to come", typeof pages === "number" ? pages : pages.length, PAGES)
}
/** The bytes are there, and the file has lost its last page meanwhile. */
function comingBack(h: Hand): void {
  const fd = awayInMemory(h)
  comesBack(beside(h), h)
  resize(h, fd, (PAGES - 1) * PAGE)
}

/** A deleted file can leave its number in a free row. An interrupted load must restore whatever was there. */
function freeNumbers({ store, at }: World, before: Tables): string[] {
  const wrong: string[] = []
  for (let inode = 1; inode < at.inodes; inode++) {
    const row = at.inode + inode * InodeField.WORDS
    if (before.store[row + InodeField.MODE] !== 0 || store[row + InodeField.MODE] !== 0) continue
    const file = row + InodeField.FILE
    if (store[file] !== before.store[file])
      wrong.push(`free inode ${inode} has file ${store[file]} instead of ${before.store[file]}`)
  }
  return wrong
}

const worker = DISK_OWNER
export const DISK_STOPS: Readonly<Record<string, Stop>> = {
  "take what has changed": {
    prepare: changedSinceSave,
    call: (h) => coreOf(h.world).takePart(0, NO_LISTS),
    several: true,
    worker,
  },
  "pages are where the disk has put them": {
    prepare: beingWritten,
    call: (h) => coreOf(h.world).settle(copies, placesFor(copies)),
    worker,
  },
  "pages could not be written": {
    prepare: beingWritten,
    call: (h) => coreOf(h.world).settle(copies),
    worker,
  },
  "saved pages leave memory": {
    prepare: (h) => void (mapped = savedMapped(h)),
    call: (h) => letGo(coreOf(h.world), h, mapped.pages[0]!, PAGES),
    several: true,
    worker,
  },
  "a page of a file's map leaves memory": {
    prepare: (h) => void (mapped = onDisk(h)),
    call: (h) => letGo(coreOf(h.world), h, mapped.map),
    worker,
  },
  "take pages for those that only the disk has": {
    prepare: (h) => void (mapped = onDisk(h)),
    call: (h) => expects(coreOf(h.world), PAGES),
    // First it holds the pages, and then it says which.
    several: true,
    worker,
  },
  "pages have come from the disk": {
    prepare: beingRead,
    call: (h) => coreOf(h.world).pagesArrived(expected, PAGES),
    // A page that was taken back still says which place it was for, and that is behind the end of its file.
    inPlace: true,
    worker,
  },
  "pages could not be read": {
    prepare: beingRead,
    call: (h) => coreOf(h.world).pagesArrived(expected, 0),
    worker,
  },
  "pages of a file in memory are to leave the cache": {
    prepare: (h) => void inMemory(h),
    call: (h) => expect("pages", leaves(coreOf(h.world), h).length, PAGES),
    halfway: true,
    several: true,
    worker,
  },
  "somebody has the bytes of pages of a file in memory": {
    prepare: beingCopied,
    call: (h) => coreOf(h.world).settleAside(placesOf(leaving)),
    halfway: true,
    several: true,
    worker,
  },
  "nobody has room for pages of a file in memory": {
    prepare: beingCopied,
    call: (h) => coreOf(h.world).settleAside(new Int32Array(leaving.length)),
    halfway: true,
    several: true,
    worker,
  },
  "take pages for those of a file in memory that are elsewhere": {
    prepare: (h) => void awayInMemory(h),
    call: (h) => comesBack(coreOf(h.world), h),
    several: true,
    worker,
  },
  "pages of a file in memory have come back": {
    prepare: comingBack,
    call: (h) => coreOf(h.world).asideArrived(inodeInMemory(h)),
    inPlace: true,
    worker,
  },
  "look which places no file names": {
    prepare: (h) => void comingBack(h),
    call: (h) => coreOf(h.world).whichAreLost([], true),
    worker,
  },
  "a page of a file's map has come from the disk": {
    prepare: mapBeingRead,
    call: (h) => coreOf(h.world).putMap(expected, entriesOf(FIRST_PLACE)),
    several: true,
    worker,
  },
  "saved names leave memory": {
    prepare: (h) => void (cold = savedCold(h)),
    call: (h) => goes(coreOf(h.world), cold, Leaving.Gone),
    halfway: true,
    several: true,
    worker,
  },
  "names have come from the disk": {
    prepare: (h) => void (cold = awayCold(h)),
    call: (h) => expect("they are there", comes(coreOf(h.world), cold), true),
    afterStop: freeNumbers,
    halfway: true,
    several: true,
    worker,
  },
  "nobody needs the names that have come": {
    prepare: (h) => void (cold = awayCold(h)),
    call: (h) => expect("they are there", comes(coreOf(h.world), cold, cold.file + 1), false),
    halfway: true,
    several: true,
    worker,
  },
  "nobody needs the names that have come, and a file with pages in memory has no other": {
    prepare: awayLoose,
    call: (h) => expect("they are there", comes(coreOf(h.world), cold, cold.file + 1), false),
    halfway: true,
    several: true,
    worker,
  },
  "a saved file without a name leaves memory": {
    prepare: awayLoose,
    call: (h) =>
      expect("the file", coreOf(h.world).letFileGo(shared.inode, shared.file), Leaving.Gone),
    halfway: true,
    several: true,
    worker,
  },
  "take pages for the table of a directory": {
    prepare: (h) => void (cold = awayCold(h)),
    call: (h) => expect("pages", coreOf(h.world).expectAway(2) > 0, true),
    // A page that is free again may still say that it is held, so the tables are right, but not word for word as before.
    several: true,
    worker,
  },
  "nobody needs the pages for a table": {
    prepare: tableFilled,
    call: (h) => coreOf(h.world).giveAwayUp(),
    worker,
  },
  "a directory gets a table": {
    prepare: tableFilled,
    call: (h) => isTable(coreOf(h.world)),
    worker,
  },
  "a directory gets another table": {
    prepare(h) {
      withTable(h)
      fillTable(h, beside(h))
    },
    call: (h) => isTable(coreOf(h.world)),
    worker,
  },
  "a saved name comes alone": {
    prepare: withTable,
    call: (h) => singleName(coreOf(h.world)),
    worker,
  },
  "a neighbour comes after the requested name": {
    prepare(h) {
      withTable(h)
      singleName(beside(h))
    },
    call: (h) => singleName(coreOf(h.world), 1),
    worker,
  },
  "a saved name leaves alone": {
    prepare(h) {
      withTable(h)
      singleName(beside(h))
    },
    call(h) {
      const disk = coreOf(h.world)
      const { made } = disk.letSomeGo(cold.inode, cold.file, 0, FIRST_NAME, 0, 1, {
        inodes: 1,
        entries: 1,
      })
      expect("it has left", made.entries > 0, true)
    },
    worker,
  },
  "a directory loses its table": {
    prepare: withTable,
    call: (h) =>
      expect("the table", coreOf(h.world).letAwayGo(cold.inode, cold.file), Leaving.Gone),
    worker,
  },
  "somebody gets an answer to a listing": {
    prepare: withTable,
    call: (h) => expect("room for it", coreOf(h.world).putAnswer(ASKED, ENTRIES), true),
    // As with the pages for a table.
    several: true,
    worker,
  },
  "nobody waits for the answers to two listings any more": {
    prepare(h) {
      withTable(h)
      const disk = beside(h)
      for (const load of [ASKED, ASKED + 1])
        expect("room for it", disk.putAnswer(load, ENTRIES), true)
    },
    call: (h) => expect("answers that stay", coreOf(h.world).takeAnswersBack(), 0),
    several: true,
    worker,
  },
  "a save frees a directory with a table": {
    prepare(h) {
      mkdir(h, "/open/gone")
      saveBefore(h)
      const inode = h.look("/open/gone").ino
      const { w, at } = h.world.files
      cold = { inode, file: fileAt(w, at, inode), names: [], here: new Map() }
      const disk = beside(h)
      fillTable(h, disk)
      isTable(disk)
      rmdir(h, "/open/gone")
    },
    call: (h) => coreOf(h.world).takePart(0, NO_LISTS),
    several: true,
    worker,
  },
  "the disk has lost a name that nobody saw": {
    prepare: awayShared,
    call: (h) => expect("told", coreOf(h.world).loseSavedName(shared.inode, shared.file), true),
    worker,
  },
  // Of all files only one without a name was changed since the last save.
  "the disk Worker rests while another tab has the file": {
    prepare(h) {
      const fd = h.open("/open/gone", CREATE)
      unlink(h, "/open/gone")
      saveBefore(h)
      fillAt(h, fd, 0, PAGE)
      h.world.files.w[Head.DISK_IDLE] = DiskState.AWAKE
    },
    call(h) {
      expect("whether anything is unsaved", coreOf(h.world).listen(false, false), false)
      // Else the next change would wake nobody.
      expect("the disk Worker's state", h.world.files.w[Head.DISK_IDLE], DiskState.IDLE)
    },
    worker,
  },
  "the disk has answered": {
    prepare: (h) => {
      awaitDisk(h)
      setProcessWord(h.world.kernel, h.task.slot, P.Worker, OTHER)
    },
    call: (h) => coreOf(h.world).answered(),
    wakes: true,
    worker,
  },
}

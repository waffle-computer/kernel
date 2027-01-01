/** One word missing or wrong where only the disk Worker looks. Each case has a volume of its own. */
import type { DiskCore, Listed } from "../../../kernel/core/disk/disk.ts"
import { Making } from "../../../kernel/core/making.ts"
import { Leaving } from "../../../kernel/core/shared-numbers.ts"
import type { Copy } from "../../../kernel/tables/disk.ts"
import { mountRow } from "../../../kernel/tables/mounts.ts"
import { ROOT_INO } from "../../../kernel/tables/files.ts"
import {
  DentryField as D,
  fileAt,
  Head,
  InodeField as I,
  MountField,
  OverflowField,
  PageField as P,
} from "../../../kernel/tables/store.ts"
import { PLACES } from "../../../tooling/kernel-numbers.ts"
import { LONG, stopClock } from "../world.ts"
import { Folder } from "./away-folder.ts"
import { stopped } from "./broken.ts"
import { coreNamed } from "./builds.ts"
import { CREATE, PAGE, pagesOf, Volume } from "./disk-volume.ts"
import { FileRows } from "./file-rows.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { fillAt, mkdir, symlink } from "./programs.ts"
import { chooseCore } from "./version.ts"

const DIRECTORY = "/few"
const NAME = "a"
const PATH = `${DIRECTORY}/${NAME}`
const PAGES = 3
const NAMES = 7
/** Any place on the disk will do, and any page for a table. */
const BLOCK = 77
const SOME_PAGE = 5
const NO_LISTS: Listed = { list: () => {} }

/** A directory with one file, of which nothing is saved. */
class OnDisk {
  readonly volume = new Volume()
  readonly rows: FileRows
  constructor(
    readonly f: Findings,
    readonly path = PATH,
  ) {
    const { h } = this.volume
    mkdir(h, DIRECTORY)
    const { at, kernel, store } = h.world
    this.rows = new FileRows({ memory: kernel.memory, at, w: store })
    this.fill()
  }
  protected fill(): void {
    const { h } = this.volume
    const fd = h.open(this.path, CREATE)
    this.f.equal("writing", fillAt(h, fd, 0, PAGES * PAGE), 0)
    h.world.five.close(fd)
  }
  get w(): Int32Array {
    return this.volume.h.world.store
  }
  get core(): DiskCore {
    return this.volume.core
  }
  /** The row of this path, counted in rows. */
  row(path = this.path): number {
    return this.volume.h.world.rowOf(path)
  }
  /** Where the words of an entry are. */
  entry(name = NAME, directory = DIRECTORY): number {
    return this.rows.entryIn(directory === "/" ? ROOT_INO : this.row(directory), name)
  }
  numberOf(entry: number): number {
    return (entry - this.volume.at.dentry) / D.WORDS
  }
  page(page: number, field: P): number {
    return this.volume.at.pageTable + page * P.WORDS + field
  }
  inode(field: I): number {
    return this.volume.at.inode + this.row() * I.WORDS + field
  }
  stops(place: number, row: number, call: () => unknown): void {
    stopped(this.f, this.volume.h, place, row, call)
  }
  save(): void {
    this.f.equal("the save", this.volume.disk.commit(), 0)
  }
  /** All parts of a save. */
  take(): void {
    for (let parts = 0; ; parts++) if (this.core.takePart(parts, NO_LISTS).isLast) return
  }
  /** Pages leave memory that nobody has used since the last look. */
  look(): Int32Array {
    const { at } = this.volume
    return this.core.letPagesGo(0, at.pages, at.pages).aside
  }
  /** A page that was used gets a second chance. */
  letGo(): void {
    for (let time = 0; time < 2; time++) this.look()
    this.f.equal("pages in memory", pagesOf(this.volume, this.path).length, 0)
  }
  /** The tables say that no page is free, but not in their count. */
  loseFreePages(): void {
    this.w[Head.PAGE_FREE] = 0
    this.w[Head.PAGE_HIGH] = this.volume.at.pages
  }
}
/** A directory with an empty one in it. */
class Folders extends OnDisk {
  protected override fill(): void {
    mkdir(this.volume.h, this.path)
  }
}
/** The same in a volume that is only in memory. */
class InMemory extends OnDisk {
  protected override fill(): void {
    const { root } = this.volume.h.world
    root.make({ kind: Making.MOUNT, path: DIRECTORY, mode: 0o755, pages: 2 * PAGES })
    super.fill()
  }
  /** All pages of the file wait for a place of their own. */
  setAside(): Int32Array {
    for (let time = 0; time < 2; time++) {
      const aside = this.look()
      if (aside.length === PAGES) return aside.fill(BLOCK)
    }
    throw new Error("the pages stay in memory")
  }
}

/** The names of the directory come, `field` of the file is `value` then, and nobody needs them any more. */
function comesInVain(f: Findings, field: I, value: number, disk = new OnDisk(f)): void {
  disk.save()
  const { core, disk: volume, h } = disk.volume
  const directory = disk.row(DIRECTORY)
  f.equal("they leave", letNamesGo(disk), Leaving.Gone)
  let row = 0
  core.between = () => {
    row = core.stage[0]!
    h.world.store[disk.volume.at.inode + row * I.WORDS + field] = value
  }
  const { namesThere } = core
  core.namesThere = (inode, file) => namesThere.call(core, inode, file + 1)
  // Which row the file gets is known only once it has come.
  stopped(
    f,
    h,
    PLACES.InodeStillInUse,
    () => row,
    () => volume.names.bring(directory),
  )
}

const cases: Cases = {
  "a file that has come is given back while somebody has it open": (f) =>
    comesInVain(f, I.OPENS, 1),
  "a file that has come is given back while it has another name": (f) => comesInVain(f, I.NAMED, 2),
  "a file that has come is given back while its row is free": (f) => comesInVain(f, I.MODE, 0),
  "a directory that has come is given back while it has a table": (f) =>
    comesInVain(f, I.AWAY, SOME_PAGE, new Folders(f)),
  "a directory ends that has a table"(f) {
    const disk = new InMemory(f)
    const path = `${DIRECTORY}/empty`
    mkdir(disk.volume.h, path)
    const row = disk.row(path)
    disk.w[disk.volume.at.inode + row * I.WORDS + I.AWAY] = SOME_PAGE
    disk.stops(PLACES.InodeStillInUse, row, () => disk.volume.h.world.root.rmdir(path))
  },
  "a file ends that somebody has open"(f) {
    const disk = new OnDisk(f)
    const { world } = disk.volume.h
    const row = disk.row()
    disk.volume.h.open(PATH)
    f.equal("unlink", world.root.unlink(PATH), 0)
    disk.w[Head.DYING] = row
    disk.stops(PLACES.InodeStillInUse, row, () => world.kernel.core!.reap())
  },
  "the disk is to free a file that somebody has open"(f) {
    const disk = new OnDisk(f)
    disk.save()
    const [row, opens] = [disk.row(), disk.inode(I.OPENS)]
    f.equal("unlink", disk.volume.h.world.root.unlink(PATH), 0)
    disk.w[opens] = 1
    disk.stops(PLACES.InodeStillInUse, row, () => disk.take())
  },
  "a save of a name that is in no directory"(f) {
    const disk = new OnDisk(f)
    const entry = disk.entry()
    disk.w[entry + D.PARENT] = 0
    disk.stops(PLACES.EntryWithoutParent, disk.numberOf(entry), () => disk.take())
  },
  "a save of a name of no file"(f) {
    const disk = new OnDisk(f)
    const entry = disk.entry()
    disk.w[entry + D.CHILD] = 0
    disk.stops(PLACES.EntryWithoutChild, disk.numberOf(entry), () => disk.take())
  },
  "a save of a directory that a volume hides, which doesn't say so"(f) {
    const disk = new InMemory(f)
    const volume = disk.w[disk.inode(I.VOLUME)]!
    disk.w[mountRow(volume) + MountField.COVERED] = 0
    disk.stops(PLACES.MountWithoutDirectory, volume, () => disk.take())
  },
  "a save of a long name that has lost its last piece"(f) {
    const disk = new OnDisk(f, `${DIRECTORY}/${LONG}`)
    const first = disk.w[disk.entry(LONG) + D.NAME]!
    disk.w[disk.volume.at.dentry + first * D.WORDS + OverflowField.NEXT] = 0
    disk.stops(PLACES.TextWithoutPiece, first, () => disk.take())
  },
  "a save of a link whose text has no piece at all"(f) {
    const disk = new OnDisk(f)
    symlink(disk.volume.h, LONG, "/link")
    const link = disk.w[disk.entry("link", "/") + D.CHILD]!
    disk.w[disk.volume.at.inode + link * I.WORDS + I.DIRECT] = 0
    disk.stops(PLACES.TextWithoutPiece, 0, () => disk.take())
  },
  "a page that is being written and has no file"(f) {
    const disk = new OnDisk(f)
    disk.take()
    const [page] = pagesOf(disk.volume, PATH) as [number]
    disk.w[disk.page(page, P.INODE)] = 0
    disk.stops(PLACES.PageWithoutInode, page, () => disk.core.frozen())
  },
  "a page was written that nobody was writing"(f) {
    const disk = new OnDisk(f)
    disk.take()
    const copies: Copy[] = disk.core.frozen()
    const { page } = copies[1]!
    disk.w[disk.page(page, P.STATE)] = 0
    const blocks = new Int32Array(copies.length).fill(BLOCK)
    disk.stops(PLACES.PageNotFrozen, page, () => disk.core.settle(copies, blocks))
  },
  "a saved page that its file does not name"(f) {
    const disk = new OnDisk(f)
    disk.save()
    const word = disk.inode(I.DIRECT)
    const page = disk.w[word]!
    disk.w[word] = 0
    disk.stops(PLACES.PageOutsideItsFile, page, () => disk.letGo())
  },
  "a page that was set aside and has no file"(f) {
    const disk = new InMemory(f)
    const [page] = pagesOf(disk.volume, PATH) as [number]
    const places = disk.setAside()
    disk.w[disk.page(page, P.INODE)] = 0
    disk.stops(PLACES.PageWithoutInode, page, () => disk.core.settleAside(places))
  },
  "a page that was set aside and that its file does not name"(f) {
    const disk = new InMemory(f)
    const places = disk.setAside()
    const word = disk.inode(I.DIRECT)
    const page = disk.w[word]!
    disk.w[word] = 0
    disk.stops(PLACES.PageOutsideItsFile, page, () => disk.core.settleAside(places))
  },
  "pages from the disk when fewer are free than the tables say"(f) {
    const disk = new OnDisk(f)
    disk.save()
    disk.letGo()
    disk.loseFreePages()
    disk.stops(PLACES.FreePagesMissing, 0, () => disk.core.expectPages(disk.row(), 0, PAGES))
  },
  "pages that come back from aside when fewer are free than the tables say"(f) {
    const disk = new InMemory(f)
    disk.core.settleAside(disk.setAside())
    f.equal("pages in memory", pagesOf(disk.volume, PATH).length, 0)
    disk.loseFreePages()
    disk.stops(PLACES.FreePagesMissing, 0, () => disk.core.expectAside(disk.row(), 0, PAGES))
  },
  "the table of a directory has a name more or less than it counts"(f) {
    for (const counted of [NAMES - 1, NAMES + 1]) {
      const folder = new Folder(f, NAMES)
      folder.letNamesGo()
      folder.make()
      folder.set(I.AWAY_COUNT, counted)
      const { h, away } = folder.volume
      stopped(f, h, PLACES.TornNameTable, folder.row, () => away.make(folder.row))
    }
  },
  "names leave memory, and one of them has no file"(f) {
    const disk = new OnDisk(f)
    disk.save()
    const entry = disk.entry()
    disk.w[entry + D.CHILD] = 0
    disk.stops(PLACES.EntryWithoutChild, disk.numberOf(entry), () => letNamesGo(disk))
  },
  "names leave memory, and one of them is not found by its hash"(f) {
    const disk = new OnDisk(f)
    disk.save()
    const entry = disk.entry()
    const row = disk.numberOf(entry)
    const { buckets, inode } = disk.volume.at
    const chain = disk.w.subarray(buckets, inode).indexOf(row)
    f.isTrue("it is the first name of its chain", chain >= 0)
    disk.w[buckets + chain] = disk.w[entry + D.BUCKET_NEXT]!
    disk.stops(PLACES.EntryOutsideItsChain, row, () => letNamesGo(disk))
  },
}
function letNamesGo(disk: OnDisk): unknown {
  const row = disk.row(DIRECTORY)
  return disk.core.letNamesGo(row, fileAt(disk.w, disk.volume.at, row), 0).leaving
}
stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
await runCases(cases, () => false)

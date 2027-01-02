/**
 * The names of directories leave memory, and come back in more parts than one, because the disk Worker's stage has no room for all.
 * Programs change files between two parts, or take the room that the names were to have.
 * `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/disk-names.ts [CASE...]`
 */
import type { FreeRows } from "../../../kernel/core/disk/names.ts"
import { Leaving } from "../../../kernel/core/shared-numbers.ts"
import { Making } from "../../../kernel/core/making.ts"
import { fileAt, Head } from "../../../kernel/tables/store.ts"
import { Errno } from "../../../kernel/tables/files.ts"
import { Damaged } from "../../../store/disk/damage.ts"
import { HandleLost } from "../../../store/disk/disk-file.ts"
import { Item } from "../../../store/disk/items.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { endDisk } from "../../../../../lab/combined/core/stops.ts"
import { answering, broken, LONG, MOST_ROWS as MOST, ROWS_FOR_A_MOVE, stopClock } from "../world.ts"
import { linesOf } from "./beside-disk.ts"
import { coreNamed } from "./builds.ts"
import { atOnce, CREATE, differ, isLeftOutIn, isSaved, PAGE, Volume } from "./disk-volume.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, onWaits, runCases } from "./findings.ts"
import { standsFor } from "./image.ts"
import { OwnPage } from "./own-page.ts"
import { Program } from "./program.ts"
import {
  bytesOf,
  fillAt,
  link,
  mkdir,
  mkfifo,
  parking,
  readAt,
  rename,
  rmdir,
  stat,
  symlink,
  unlink,
} from "./programs.ts"
import { childOf } from "./relatives.ts"
import { chooseCore } from "./version.ts"

const ALL: Readonly<FreeRows> = { inodes: MOST, entries: MOST }
/** Files in `/many` with another name in `/links`. The names of the first come with the first part, and those of the last at the end. */
const [FIRST, MIDDLE, LAST] = [1, 301, 598] as const
/** So few that programs can soon take all that are free. The texts of the links need most of those for names. */
const FEW_ROWS = 3_600

const fileIn = ({ world: { store, at } }: Hand, row: number): number => fileAt(store, at, row)
/** A directory with a name of each kind, and one that isn't there. */
const FEW = ["/few/a", `/few/${LONG}`, "/few/link", "/few/directory", "/few/b"] as const
const ASKED: readonly (readonly [path: string, errno: number])[] = [
  ...FEW.map((path) => [path, 0] as const),
  ["/few/missing", Errno.NOENT],
]
function fewNames(f: Findings): { volume: Volume; row: number } {
  const volume = new Volume()
  const { h, disk } = volume
  const [file, long, far, directory, second] = FEW
  mkdir(h, "/few")
  for (const path of [file, long]) h.world.five.close(h.open(path, CREATE))
  symlink(h, "a", far)
  mkdir(h, directory)
  link(h, file, second)
  f.equal("the save before", disk.commit(), 0)
  return { volume, row: h.look("/few").ino }
}
/** Somebody asks for each of these names. */
class Looks {
  told = 0
  waits = 0
  constructor(private readonly f: Findings) {}
  readonly look = (h: Hand): void => {
    for (const [path, errno] of ASKED) this.isTold(h, path, errno)
  }
  isTold(h: Hand, path: string, errno: number): void {
    const said = atOnce(h, () => stat(h, path))
    if (said === undefined) return void this.waits++
    this.told++
    if (said !== errno) this.f.equal(path, said, errno)
  }
}

class Coming {
  readonly volume: Volume
  /** What is in the volume when all of it is in memory. */
  readonly before: readonly string[]
  constructor(f: Findings, rows?: number) {
    this.volume = new Volume(rows).fill()
    const { h, disk } = this.volume
    const fd = h.open(`/many/f${FIRST}`, { write: true })
    fillAt(h, fd, 0, PAGE)
    h.world.five.close(fd)
    for (const i of [FIRST, MIDDLE, LAST]) link(h, `/many/f${i}`, `/links/also${i}`)
    f.equal("the save before", disk.commit(), 0)
    this.before = this.lines
  }
  get lines(): string[] {
    return linesOf(this.volume.h.world.files, this.volume.disk)
  }
  get free(): FreeRows {
    return this.volume.core.countFreeRows(ALL)
  }
  /** All names leave memory with their files. */
  letAllGo(): void {
    const { h, disk } = this.volume
    answering.disk(h.world.kernel).namesGo(disk)
  }
  /** Asks whether the names of `/many` can leave memory. Those of `/links` stay. `keep` is the row of a file that has to stay. */
  askMany(keep = 0): number {
    const { h, core } = this.volume
    const row = h.look("/many").ino
    return core.letNamesGo(row, fileIn(h, row), keep).leaving
  }
  /** They leave. Answers the row of `/many`. */
  letManyGo(f: Findings): number {
    const row = this.volume.h.look("/many").ino
    f.equal("the names of /many", this.askMany(), Leaving.Gone)
    return row
  }
  /** What is in `under` hasn't changed. */
  isAsBefore(f: Findings, under = "/"): void {
    const isThere = (line: string): boolean => line.startsWith(under)
    const [lines, before] = [this.lines.filter(isThere), this.before.filter(isThere)]
    f.isTrue("there is something", before.length > 0)
    f.equal("lost", differ(before, lines), "")
    f.equal("too much", differ(lines, before), "")
    f.isWhole(this.volume.h)
  }
}
class Lost extends Error {}
function isLostIn(work: () => unknown): boolean {
  try {
    work()
    return false
  } catch (error) {
    if (error instanceof Lost) return true
    throw error
  }
}
/** Whoever has all in memory has as many free rows as before. */
function hasRowsOf(f: Findings, now: FreeRows, before: FreeRows): void {
  f.equal("free rows of files", now.inodes, before.inodes)
  f.equal("free rows of names", now.entries, before.entries)
}

/**
 * A file has lost its name in memory, and a save has taken it with a new page. Its other name comes and is given back: in the middle of
 * that save, as when a program needs a name while the page is written, or after the disk has refused the page.
 */
function givesBackBesideSave(f: Findings, isRefused: boolean): void {
  const coming = new Coming(f)
  const { core, disk, file, h } = coming.volume
  const { five } = h.world
  const row = coming.letManyGo(f)
  const [here, away] = [`/links/also${FIRST}`, `/many/f${FIRST}`]
  const fd = h.open(here, { write: true })
  f.equal("the write", fillAt(h, fd, PAGE, PAGE), 0)
  five.close(fd)
  unlink(h, here)

  const { namesThere, settle } = core
  const giveBack = (): void => {
    const [free, before] = [coming.free, broken(h.world)]
    core.namesThere = (inode, of) => namesThere.call(core, inode, of + 1)
    f.equal("names that nobody needs", disk.names.bring(row), 0)
    core.namesThere = namesThere
    hasRowsOf(f, coming.free, free)
    f.equal("the tables", broken(h.world).join("; "), before.join("; "))
  }
  core.settle = (copies, blocks) => {
    core.settle = settle
    f.equal("pages of the save", copies.length, 1)
    f.equal("the disk has refused them", blocks === undefined, isRefused)
    if (!isRefused) giveBack()
    settle.call(core, copies, blocks)
    if (isRefused) giveBack()
  }
  file.isDiskFull = isRefused
  f.equal("the save", disk.commit(), isRefused ? -Errno.NOSPC : 0)
  f.isTrue("its page was written", core.settle === settle)
  file.isDiskFull = false
  f.equal("the save after", disk.commit(), 0)
  f.isWhole(h)
  f.equal("the names of /many", disk.names.bring(row), 0)
  f.equal("links of the file", h.look(away).nlink, 1)
  const reader = h.open(away, {})
  parking.park = () => disk.serveLoads()
  f.equal("the read", readAt(h, reader, PAGE, PAGE), 0)
  parking.park = undefined
  f.equal("what the page has", bytesOf(h)[0], 1)
  five.close(reader)
  f.isWhole(h)
  isSaved(f, coming.volume)
}

const cases: Cases = {
  "a directory that has come back in another row can leave again"(f) {
    const { h, disk, core } = new Volume()
    const { five } = h.world
    const make = (path: string): void => void five.close(h.open(path, CREATE))
    const save = (): void => f.equal("a save", disk.commit(), 0)
    mkdir(h, "/above")
    mkdir(h, "/above/below")
    make("/above/below/first")
    save()
    // Empty it leaves with the one above it, and nobody asks for its names.
    unlink(h, "/above/below/first")
    save()
    const [above, before] = [h.world.rowOf("/above"), h.world.rowOf("/above/below")]
    f.equal("both", core.letNamesGo(above, fileIn(h, above), 0).leaving, Leaving.Gone)
    make("/in-its-place")
    f.equal("the names of /above", disk.names.bring(above), 0)
    const below = h.world.rowOf("/above/below")
    f.isTrue("it has another row", below !== before)
    make("/above/below/second")
    save()
    const file = fileIn(h, below)
    answering.disk(h.world.kernel).namesGo(disk)
    f.equal("whether it is still there", core.letNamesGo(below, file, 0).leaving, Leaving.NotHere)
    f.isWhole(h)
  },
  "a pipe that comes back has nothing of the directory that had its row before"(f) {
    const { h, disk, core } = new Volume()
    mkdir(h, "/few")
    f.equal("the pipe", mkfifo(h, "/few/pipe"), 0)
    mkdir(h, "/gone")
    f.equal("the save before", disk.commit(), 0)
    const [few, gone] = [h.world.rowOf("/few"), h.world.rowOf("/gone")]
    f.equal("the names", core.letNamesGo(few, fileIn(h, few), 0).leaving, Leaving.Gone)
    rmdir(h, "/gone")
    f.equal("the next save", disk.commit(), 0)
    f.equal("the names of /few", disk.names.bring(few), 0)
    f.equal("the row of the pipe", h.world.rowOf("/few/pipe"), gone)
    f.isWhole(h)
  },
  "a name for which the stage has no room is told before any other comes"(f) {
    const { volume, row } = fewNames(f)
    const { core, disk, h } = volume
    const { tree } = disk.index
    f.equal("the names", core.letNamesGo(row, fileIn(h, row), 0).leaving, Leaving.Gone)
    const scan = tree.scanFile.bind(tree)
    let names = 0
    tree.scanFile = (from, kind, arg, visit) =>
      scan(from, kind, arg, (file, found, cookie, words, at, length) => {
        if (found !== Item.NAME || ++names !== 2)
          return visit(file, found, cookie, words, at, length)
        const long = new Int32Array(core.stage.length)
        long.set(words.subarray(at, at + length))
        return visit(file, found, cookie, long, 0, long.length)
      })
    core.parts = 0
    // Whoever tries once more after that would do so for ever.
    core.between = () => {
      throw new Error("a part has come")
    }
    f.equal("a damaged directory", disk.names.bring(row), -Errno.IO)
    tree.scanFile = scan
    core.between = undefined
    f.equal("the names of /few", disk.names.bring(row), 0)
    f.isWhole(h)
  },
  "names that have left come back as they were"(f) {
    const coming = new Coming(f)
    const { volume, free } = coming
    const { h, core, disk } = volume
    const row = h.look(`/many/f${LAST}`).ino
    coming.letAllGo()
    f.isTrue("the files have left with them", coming.free.inodes > free.inodes + LAST)
    f.equal("the file that a free row names", fileIn(h, row), 0)
    f.isWhole(h)
    core.parts = 0
    coming.isAsBefore(f)
    f.isTrue(`more than three parts, and not ${core.parts}`, core.parts > 3)
    hasRowsOf(f, coming.free, free)
    unlink(h, "/many/f2")
    f.equal("the next save", disk.commit(), 0)
    isSaved(f, volume)
  },
  "a directory stays while the tree doesn't have all of it, or somebody uses it"(f) {
    const coming = new Coming(f)
    const { volume } = coming
    const { h, disk } = volume
    const write = (path: string, bytes: number): number => {
      const fd = h.open(path, CREATE)
      fillAt(h, fd, 0, bytes)
      return h.world.five.close(fd)
    }
    const changes: Readonly<Record<string, () => number>> = {
      "a name is gone": () => unlink(h, "/many/f2"),
      "a name is new": () => rename(h, "/many/f8", "/many/new"),
      "a file is new": () => write("/many/newer", 0),
      "a file has other bytes": () => write("/many/f4", PAGE),
    }
    for (const [what, change] of Object.entries(changes)) {
      f.equal(`the call: ${what}`, change(), 0)
      f.equal(what, coming.askMany(), Leaving.Stays)
      f.equal(`the save after: ${what}`, disk.commit(), 0)
    }
    f.equal("somebody needs a file", coming.askMany(h.look("/many/f5").ino), Leaving.Stays)
    const fd = h.open("/many/f5", {})
    f.equal("a file is open", coming.askMany(), Leaving.Stays)
    h.world.five.close(fd)
    const row = coming.letManyGo(f)
    f.equal("the names of /many", disk.names.bring(row), 0)
    f.isWhole(h)
    isSaved(f, volume)
  },
  "two programs ask for the same names before the disk answers"(f) {
    // The files fit once. An open file keeps the directory here when the second answer is due.
    const rows = 256
    const { h, disk, core } = new Volume(rows)
    mkdir(h, "/large")
    for (let i = 0; i < rows / 2; i++) h.world.five.close(h.open(`/large/f${i}`, CREATE))
    f.equal("another name", link(h, "/large/f0", "/open/also"), 0)
    f.equal("the save", disk.commit(), 0)
    const row = h.world.rowOf("/large")
    f.equal("the names leave", core.letNamesGo(row, fileIn(h, row), 0).leaving, Leaving.Gone)

    const first = new Program(h)
    const second = new Program(h)
    second.by = childOf(h, h.task)
    f.equal("the open", second.open("/open/also"), 0)
    const fd = second.opened!
    const answers = onWaits(second, () => disk.serveLoads())
    onWaits(first, () => f.equal("the second lookup", second.stat("/large/f2"), 0))
    f.equal("the first lookup", first.stat("/large/f1"), 0)
    f.equal("both waited for the disk", answers(), 1)
    f.equal("the close", second.close(fd), 0)
    f.isWhole(h)
  },
  "whoever looks at any step is told what is there, or waits"(f) {
    const { volume, row } = fewNames(f)
    const { h, core, disk } = volume
    const looks = new Looks(f)
    const leaving = volume.whileOthersLook(looks.look, () =>
      core.letNamesGo(row, fileIn(h, row), 0),
    )
    f.equal("the names", leaving.leaving, Leaving.Gone)
    f.isTrue("some were told", looks.told > FEW.length)
    f.isTrue("some had to wait", looks.waits > 0)
    f.equal(
      "the names of /few",
      volume.whileOthersLook(looks.look, () => disk.names.bring(row)),
      0,
    )
    const { told } = looks
    looks.look(h)
    f.equal("told when all are there again", looks.told - told, ASKED.length)
    f.isWhole(h)
  },
  "whoever is in the middle of a look is told what is there, or waits"(f) {
    const { volume, row } = fewNames(f)
    const { h, core, disk } = volume
    const looks = new Looks(f)
    const file = fileIn(h, row)
    const go = (): void => f.equal("the names", core.letNamesGo(row, file, 0).leaving, Leaving.Gone)
    const come = (): void => f.equal("the names of /few", disk.names.bring(row), 0)
    for (const [path, errno] of ASKED) {
      const look = (h: Hand): void => looks.isTold(h, path, errno)
      let step = 0
      for (; volume.workAt(step, look, go); step++) if (!volume.workAt(step, look, come)) come()
      f.isTrue(`more than a few steps, and not ${step}`, step > 20)
    }
    f.isTrue("some were told, and some had to wait", looks.told > 0 && looks.waits > 0)
    f.isWhole(h)
  },
  "programs change files while their names come"(f) {
    const coming = new Coming(f)
    const { volume } = coming
    const { h, core, disk } = volume
    const row = coming.letManyGo(f)
    core.parts = 0
    core.between = (parts) => {
      volume.touch(parts)
      if (parts !== 1) return
      // One has its name in `/many` by now, and the other has none in memory from here on.
      unlink(h, `/links/also${FIRST}`)
      unlink(h, `/links/also${LAST}`)
      const fd = h.open(`/links/also${MIDDLE}`, { write: true })
      fillAt(h, fd, 0, 2 * PAGE)
      h.world.five.close(fd)
      rename(h, `/links/also${MIDDLE}`, "/links/another")
    }
    f.equal("the names of /many", disk.names.bring(row), 0)
    core.between = undefined
    f.isTrue(`more than one part, and not ${core.parts}`, core.parts > 1)
    f.isWhole(h)
    f.equal("links of the first", h.look(`/many/f${FIRST}`).nlink, 1)
    f.equal("links of the last", h.look(`/many/f${LAST}`).nlink, 1)
    f.equal("size of the one between", h.look(`/many/f${MIDDLE}`).size, 2 * PAGE)
    f.equal("the save after", disk.commit(), 0)
    isSaved(f, volume)
  },
  "programs take the room while names come"(f) {
    const coming = new Coming(f, FEW_ROWS)
    const { volume } = coming
    const { h, core, disk } = volume
    const row = coming.letManyGo(f)
    const free = coming.free
    let made = 0
    core.parts = 0
    core.between = (parts) => {
      if (parts > 3) return
      const { inodes, entries } = coming.free
      for (let left = Math.min(inodes, entries - ROWS_FOR_A_MOVE); left > 0; left--)
        h.world.five.close(h.open(`/links/new${made++}`, CREATE))
    }
    f.equal("without room", disk.names.bring(row), -Errno.NOSPC)
    core.between = undefined
    f.isTrue(`programs have taken only ${made} rows`, made > 0)
    // More are free when other directories have left for these.
    f.isTrue("all that has come is given back", coming.free.inodes >= free.inodes - made)
    f.isWhole(h)
    // It writes the new files down, so that names in `/links` can leave.
    f.equal("with what makes room", disk.loader.names(row), 0)
    f.isWhole(h)
    coming.isAsBefore(f, "/many")
    f.equal("the save after", disk.commit(), 0)
    isSaved(f, volume)
  },
  "the disk Worker is lost while names come"(f) {
    const coming = new Coming(f)
    const { core, disk, h } = coming.volume
    const row = coming.letManyGo(f)
    const free = coming.free
    core.between = () => {
      throw new Lost()
    }
    f.isTrue(
      "it is lost",
      isLostIn(() => disk.names.bring(row)),
    )
    f.isTrue("some have come", coming.free.inodes < free.inodes)
    endDisk(h.world)
    hasRowsOf(f, coming.free, free)
    f.isWhole(h)
    f.isTrue("what is in memory can be used", h.look(`/links/also${FIRST}`).nlink === 2)
  },
  "nobody needs the names any more that have come"(f) {
    const coming = new Coming(f)
    const { core, disk } = coming.volume
    const row = coming.letManyGo(f)
    const free = coming.free
    const { namesThere } = core
    core.namesThere = (inode, file) => namesThere.call(core, inode, file + 1)
    f.equal("the names of /many", disk.names.bring(row), 0)
    hasRowsOf(f, coming.free, free)
    f.isWhole(coming.volume.h)
    core.namesThere = namesThere
    coming.isAsBefore(f)
  },
  // The page goes through all rows when it looks for a file by its number, so it also comes to those that no path leads to yet.
  "the page keeps no file whose names are still coming"(f) {
    const coming = new Coming(f)
    const { core, disk, h } = coming.volume
    const late = { path: "/many/late", mode: 0o666, size: PAGE, source: standsFor(0) }
    h.world.make([{ kind: Making.LATER, ...late }])
    f.equal("the save with it", disk.commit(), 0)
    const { files } = new OwnPage(h.world)
    const number = files.identityOf(h.world.rowOf(late.path))
    const row = coming.letManyGo(f)
    const free = coming.free
    const answers: number[] = []
    core.between = () => {
      for (let at = 1; at < files.w[Head.INODE_HIGH]!; at++)
        if (files.identityOf(at) === number) answers.push(files.holdPending(at))
    }
    const { namesThere } = core
    core.namesThere = (inode, file) => namesThere.call(core, inode, file + 1)
    f.equal("the names of /many", disk.names.bring(row), 0)
    core.between = undefined
    core.namesThere = namesThere
    f.isTrue("the page has seen it", answers.length > 0)
    f.equal("what the page keeps", answers.filter((answer) => answer !== 0).join(), "")
    hasRowsOf(f, coming.free, free)
    f.isWhole(h)
    f.equal("the names of /many again", disk.names.bring(row), 0)
    const handle = files.holdPending(h.world.rowOf(late.path))
    f.isTrue(`once they are there it does: ${handle}`, handle > 0)
    f.equal("the close", files.close(handle), 0)
    f.isWhole(h)
  },
  "the page can hold a file by its row as soon as its name comes alone"(f) {
    const volume = new Volume()
    const { h, disk, core } = volume
    const late = { path: "/open/late", mode: 0o666, size: PAGE, source: standsFor(0) }
    h.world.make([{ kind: Making.LATER, ...late }])
    f.equal("the save", disk.commit(), 0)
    const { files } = new OwnPage(h.world)
    const number = files.identityOf(h.world.rowOf(late.path))
    const row = h.world.rowOf("/open")
    const file = fileIn(h, row)
    f.equal("the table", volume.away.make(row), 0)
    const from = { entry: 0, cookie: 0 }
    const leave = () => core.letSomeGo(row, file, 0, from, 0, 64, ALL)
    f.isTrue("names leave", leave().made.inodes > 0)
    const program = new Program(h)
    const waits = onWaits(program, () => disk.serveLoads())
    f.equal("look", program.stat(late.path), 0)
    f.equal("a name", waits(), 1)
    const child = h.world.rowOf(late.path)
    f.equal("same file", files.identityOf(child), number)
    const handle = files.holdPending(child)
    f.isTrue("the page holds it", handle > 0)
    leave()
    f.equal("its row stays", files.identityOf(child), number)
    f.equal("the close", files.close(handle), 0)
    f.isWhole(h)
  },
  "a changed file stays when the last of its names is given back"(f) {
    const coming = new Coming(f)
    const { volume } = coming
    const { core, disk, h } = volume
    const row = coming.letManyGo(f)
    const free = coming.free.inodes
    const { namesThere } = core
    core.namesThere = (inode, file) => namesThere.call(core, inode, file + 1)
    core.parts = 0
    core.between = (parts) => {
      // Its name in `/many` has come with the first part.
      if (parts === 1) unlink(h, `/links/also${FIRST}`)
    }
    f.equal("the names of /many", disk.names.bring(row), 0)
    core.between = undefined
    core.namesThere = namesThere
    f.isWhole(h)
    f.equal("the save after", disk.commit(), 0)
    f.isWhole(h)
    f.equal(
      "rows of files that are free once the tree has the change",
      coming.free.inodes,
      free + 1,
    )
    f.equal("the names of /many once more", disk.names.bring(row), 0)
    f.equal("links of the file", h.look(`/many/f${FIRST}`).nlink, 1)
    isSaved(f, volume)
  },
  "an open file leaves memory after a close while its last name comes and is given back"(f) {
    const coming = new Coming(f)
    const { volume } = coming
    const { core, disk, h } = volume
    const { five } = h.world
    const row = coming.letManyGo(f)
    const fd = h.open(`/links/also${FIRST}`, {})
    unlink(h, `/links/also${FIRST}`)
    f.equal("the save while it is open", disk.commit(), 0)
    const free = coming.free.inodes
    const { namesThere } = core
    core.namesThere = (inode, file) => namesThere.call(core, inode, file + 1)
    core.parts = 0
    core.between = (parts) => {
      // Its name in `/many` has come with the first part.
      if (parts === 1) f.equal("the close", five.close(fd), 0)
    }
    f.equal("names that nobody needs", disk.names.bring(row), 0)
    core.between = undefined
    core.namesThere = namesThere
    f.isTrue(`more than one part, and not ${core.parts}`, core.parts > 1)
    volume.touch(1)
    f.equal("the save after", disk.commit(), 0)
    f.equal("rows of files that are free after that", coming.free.inodes, free + 1)
    f.isWhole(h)
    f.equal("the names of /many", disk.names.bring(row), 0)
    f.equal("links of the file", h.look(`/many/f${FIRST}`).nlink, 1)
    isSaved(f, volume)
  },
  "names are read only once the tree has all that a save has taken"(f) {
    const coming = new Coming(f)
    const { core, disk, h } = coming.volume
    const row = coming.letManyGo(f)
    unlink(h, `/links/also${FIRST}`)
    // The browser ends the file while the tree learns that. It is open again before the next save.
    const { index } = disk
    const { apply } = index
    index.apply = () => {
      index.apply = apply
      throw new HandleLost("ended")
    }
    disk.save()
    f.isTrue("the file has ended", index.apply === apply)
    const { namesThere } = core
    core.namesThere = (inode, file) => namesThere.call(core, inode, file + 1)
    f.equal("names that nobody needs", disk.loader.names(row), 0)
    core.namesThere = namesThere
    f.equal("the names of /many", disk.loader.names(row), 0)
    f.equal("links of the file", h.look(`/many/f${FIRST}`).nlink, 1)
    f.equal("the save after", disk.commit(), 0)
    f.equal("links of the file after that", h.look(`/many/f${FIRST}`).nlink, 1)
    isSaved(f, coming.volume)
  },
  "a file stays when its name is given back and the tree will never have its changes"(f) {
    // The first records of the save reach the tree, or none.
    for (const failsAt of [1, 2]) {
      const coming = new Coming(f)
      const { core, disk, h } = coming.volume
      const [first, last] = [`/many/f${FIRST}`, `/many/f${LAST}`]
      link(h, first, "/many/again")
      f.equal("the save of another name", disk.commit(), 0)
      const row = coming.letManyGo(f)
      // Neither has a name in memory after this, and one gets its first page.
      unlink(h, `/links/also${FIRST}`)
      const fd = h.open(`/links/also${LAST}`, { write: true })
      f.equal("the write", fillAt(h, fd, 0, PAGE), 0)
      h.world.five.close(fd)
      unlink(h, `/links/also${LAST}`)
      const { index } = disk
      const { apply } = index
      let applied = 0
      index.apply = (words, blocks) => {
        if (++applied >= failsAt) throw new Damaged("a node")
        apply.call(index, words, blocks)
      }
      f.equal("the save", disk.commit(), -Errno.IO)

      const { namesThere } = core
      core.namesThere = (inode, file) => namesThere.call(core, inode, file + 1)
      f.equal("names that nobody needs", disk.loader.names(row), 0)
      core.namesThere = namesThere
      f.equal("the names of /many", disk.loader.names(row), 0)
      f.equal("links of the file that lost one of three", h.look(first).nlink, 2)
      f.equal("links of the file that lost one of two", h.look(last).nlink, 1)
      const reader = h.open(last, {})
      f.equal("the read", readAt(h, reader, 0, PAGE), 0)
      f.equal("what the page has", bytesOf(h)[0], 1)
      h.world.five.close(reader)
      f.isWhole(h)
    }
  },
  "a file stays whose last name is given back while a save writes its page"(f) {
    givesBackBesideSave(f, false)
  },
  "a file stays whose last name is given back after its page could not be written"(f) {
    givesBackBesideSave(f, true)
  },
}

const chosen = coreNamed(process.env.LAB_CORE)
stopClock()
await chooseCore(chosen, coreFile)
await runCases(cases, isLeftOutIn(chosen))

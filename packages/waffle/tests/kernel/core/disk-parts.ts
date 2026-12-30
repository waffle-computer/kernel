/**
 * A save whose names and files need more than one part of the disk Worker's stage. Programs change files between two parts, also
 * so fast that the save would never end, and the disk Worker may be lost in each of them.
 * `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/disk-parts.ts [CASE...]`
 */
import type { RustCore } from "../../../kernel/core/core.ts"
import { DiskCore, type Listed } from "../../../kernel/core/disk/disk.ts"
import { eachRecord, Saved } from "../../../store/log/records.ts"
import { endDisk, repair } from "../../../../../lab/combined/core/stops.ts"
import { Changes } from "../core.ts"
import { Condemned } from "../../../kernel/tables/process.ts"
import type { Copy } from "../../../kernel/tables/disk.ts"
import { DISK_OWNER, Errno, G } from "../../../kernel/tables/layout.ts"
import {
  END,
  fileAt,
  Head,
  InodeField,
  ModeFlag,
  PageField,
  PageState,
} from "../../../kernel/tables/store.ts"
import {
  clearOldLinks,
  copyInto,
  copyOf,
  differences,
  restore,
  type Tables,
  tablesOf,
} from "../compared-tables.ts"
import { broken, newWorker, OTHER, stopClock } from "../world.ts"
import { clearSaved, foundIn } from "./beside-disk.ts"
import { Core, coreNamed } from "./builds.ts"
import { CREATE, differ, isSaved, lines, PAGE, Volume } from "./disk-volume.ts"
import { coreFile } from "./files.ts"
import { type Cases, runCases, whileCopying } from "./findings.ts"
import { bytesOf, fillAt, mkdir, readAt, resize, rmdir, stat, unlink } from "./programs.ts"
import { chooseCore } from "./version.ts"

/** After so many parts nobody else gets the lock until the last one is done. */
const PARTS = 10
/** A cut at each step would take hours. Every one of a part's kinds of steps comes many times. */
const CUTS = 60
const OLD_NAMES = 20
const TURNS = 4
/** Any place and row will do. */
const SOME_PLACE = 0x101
/** A file, and where a long write begins and ends in it. */
const [SIZE, FROM, TO] = [15 * PAGE, 100, 12 * PAGE + 5] as const

/** Each record as a text, with all of its words. */
function textsOf(records: readonly Int32Array[]): string[] {
  const texts: string[] = []
  const rest = (words: Int32Array, at: number, count: number): string =>
    words.subarray(at, at + count).join(" ")
  const say = (...parts: (string | number)[]): void => void texts.push(parts.join(" "))
  for (const words of records)
    eachRecord(words, {
      drop: (file) => say("drop", file),
      unname: (directory, cookie) => say("unname", directory, cookie),
      inode: (file, cut, from, at, count) => say("inode", file, cut, rest(from, at, count)),
      name: (directory, cookie, from, at, count) =>
        say("name", directory, cookie, rest(from, at, count)),
      text: (file, from, at, count) => say("text", file, rest(from, at, count)),
      placed: (file) => say("placed", file),
    })
  return texts.toSorted()
}
const NO_LISTS: Listed = { list: () => {} }
const NOBODY = { saved: () => {}, dropped: () => {} }
function takeAll(core: DiskCore): { records: Int32Array[]; copies: Copy[]; parts: number } {
  const records: Int32Array[] = []
  for (;;) {
    const part = core.takePart(records.length, NO_LISTS)
    records.push(part.records)
    if (part.isLast) return { records, copies: core.frozen(), parts: records.length }
  }
}
/** What TypeScript takes from a copy of the tables, and what is left there. */
function takenInTypeScript({ store, at }: Tables): ReturnType<Changes["take"]> {
  return new Changes(store, at, (work) => work(), NOBODY).take()
}
/** The pages that somebody fills for a long write, with what each says about itself. */
function heldIn({ h }: Volume): Map<number, number> {
  const { store, at } = h.world
  const states = Array.from(
    { length: at.pages },
    (_, page) => store[at.pageTable + page * PageField.WORDS + PageField.STATE]!,
  )
  return new Map(Array.from(states.entries()).filter(([, state]) => (state & PageState.HELD) !== 0))
}
const cases: Cases = {
  "a memory object stays off disk while its directory keeps the same bit"(f) {
    const volume = new Volume()
    const { h, core } = volume
    const { store, at } = h.world
    f.equal("make directory", mkdir(h, "/later"), 0)
    f.isTrue("make file", h.open("/later/mapped", CREATE) >= 0)
    h.world.root.awaitNames("/later")
    const expected = new Map<number, number>()
    for (const path of ["/later", "/later/mapped"]) {
      const row = h.world.rowOf(path)
      const field = at.inode + row * InodeField.WORDS + InodeField.MODE
      const mode = store[field]!
      // Only the future mapping code can mark an ordinary saved file.
      if (path === "/later/mapped") store[field] = mode | ModeFlag.MEMORY_OBJECT
      expected.set(fileAt(store, at, row), path === "/later" ? mode | ModeFlag.NAMES_COME : mode)
    }
    f.equal("a marked file has no children", stat(h, "/later/mapped/child"), Errno.NOTDIR)
    const before = takenInTypeScript(copyOf(volume.tables))
    for (const records of [before.records, takeAll(core).records]) {
      const found = new Map<number, number>()
      for (const words of records)
        eachRecord(words, {
          inode: (id, _cut, from, start) => void found.set(id, from[start + Saved.MODE]!),
          drop() {},
          unname() {},
          name() {},
          text() {},
          placed() {},
        })
      for (const [file, mode] of expected) f.equal("saved mode", found.get(file), mode)
    }
  },
  "all parts together take what TypeScript takes at once"(f) {
    const volume = new Volume().fill()
    f.equal("the save before", volume.disk.commit(), 0)
    volume.changeAll()
    const before = copyOf(volume.tables)
    const expected = takenInTypeScript(before)
    const { records, copies, parts } = takeAll(volume.core)
    f.isTrue(`more than three parts, and not ${parts}`, parts > 3)
    const [got, want] = [textsOf(records), textsOf(expected.records)]
    f.equal("records", got.length, want.length)
    f.equal("too much", differ(got, want), "")
    f.equal("missing", differ(want, got), "")
    f.equal("pages", JSON.stringify(copies), JSON.stringify(expected.copies))
    const now = copyOf(volume.tables)
    for (const tables of [now, before]) {
      clearSaved(tables)
      clearOldLinks(tables)
    }
    f.equal("the tables", lines(differences(now, before)), "")
  },
  "what programs change between two parts is in the save too"(f) {
    const volume = new Volume().fill()
    const { h, core, disk } = volume
    mkdir(h, "/links/gone")
    let made = 0
    core.between = (parts) => {
      made++
      volume.touch(parts)
      unlink(h, `/many/f${parts}`)
      if (parts === 2) rmdir(h, "/links/gone")
      const fd = h.open(`/many/new${parts}`, CREATE)
      fillAt(h, fd, 0, PAGE)
      h.world.five.close(fd)
    }
    f.equal("the save", disk.commit(), 0)
    f.isTrue(`programs had ${made} turns`, made > 3)
    isSaved(f, volume)
    f.isWhole(h)
    core.between = undefined
    f.equal("the next save", disk.commit(), 0)
    isSaved(f, volume)
  },
  "a name goes from its own directory, also when somebody has that one's row by the next part"(f) {
    const volume = new Volume().fill()
    const { h, core, disk } = volume
    const names = Array.from({ length: OLD_NAMES }, (_, i) => `/old/${i}`)
    mkdir(h, "/old")
    for (const name of names) h.world.five.close(h.open(name, CREATE))
    f.equal("the save before", disk.commit(), 0)
    // The texts of all links need more than one part.
    for (let time = 0; time < TURNS; time++) volume.touch(time)
    for (const name of names) unlink(h, name)
    f.equal("rmdir", rmdir(h, "/old"), 0)
    core.parts = 0
    // Enough directories to get every row that is free now. The names in each have the numbers that those in the old one had.
    core.between = (parts) => {
      const paths = Array.from({ length: OLD_NAMES + 2 }, (_, i) => `/new${parts}-${i}`)
      for (const path of paths) mkdir(h, path)
      for (const path of paths) h.world.five.close(h.open(`${path}/file`, CREATE))
    }
    f.equal("the save", disk.commit(), 0)
    f.isTrue(`it had only ${core.parts} parts`, core.parts > 2)
    isSaved(f, volume)
  },
  "a page that somebody fills for a long write is in the next save, and not in this one"(f) {
    const volume = new Volume()
    const { h, core, disk } = volume
    const fd = h.open("/long", CREATE)
    fillAt(h, fd, 0, SIZE)
    f.equal("the save before", disk.commit(), 0)
    // The disk still waits for the pages of this one, and the write takes those first.
    const gone = h.open("/gone", CREATE)
    fillAt(h, gone, 0, SIZE)
    h.world.five.close(gone)
    unlink(h, "/gone")

    const isOnList = (state: number): boolean => (state & PageState.DIRTY) !== 0
    let saves = 0
    const save = (): void => {
      saves++
      const before = heldIn(volume)
      const onList = Array.from(before.values()).filter(isOnList).length
      f.isTrue(`only ${onList} of these pages are on the list for the disk`, onList >= TO / PAGE)
      f.equal("the save in the middle", disk.commit(), 0)
      const both = core.written.filter((page) => before.has(page))
      f.equal("pages in the save that no file has", both.join(), "")
      f.equal("the list afterwards", h.head(Head.DIRTY_PAGES), END)
      const after = heldIn(volume)
      f.equal("held pages", Array.from(after.keys()).join(), Array.from(before.keys()).join())
      f.isTrue("they are on no list", !Array.from(after.values()).some(isOnList))
      isSaved(f, volume)
    }
    let errno = -1
    whileCopying(() => (errno = fillAt(h, fd, FROM, TO - FROM)), save)
    f.equal("the write", errno, 0)
    f.equal("saves in the middle", saves, 1)
    f.equal("the read", readAt(h, fd, 0, SIZE), 0)
    const byteAt = (place: number): number =>
      1 + ((place >= FROM && place < TO ? place - FROM : place) % 251)
    const bytes = bytesOf(h)
    f.equal("how many bytes", bytes.length, SIZE)
    f.equal(
      "the first wrong byte",
      bytes.findIndex((byte, place) => byte !== byteAt(place)),
      -1,
    )
    f.isWhole(h)
    f.equal("the next save", disk.commit(), 0)
    isSaved(f, volume)
  },
  "a save ends, however fast programs change files"(f) {
    const volume = new Volume().fill()
    const { h, core, disk } = volume
    core.between = (parts) => {
      if (parts > 2 * PARTS) throw new Error("a save without an end")
      volume.touch(parts)
    }
    f.equal("the save", disk.commit(), 0)
    const { kept, parts } = core
    f.isTrue(`it had only ${parts} parts`, parts > PARTS)
    f.equal("the first part with the lock kept", kept.indexOf(true), PARTS)
    f.isTrue("it is kept until the last", kept.slice(PARTS, -1).every(Boolean))
    f.equal("the lock after the last", kept.at(-1), false)
    isSaved(f, volume)
    f.isWhole(h)
  },
  "a lost save releases pages cut before and after the disk Worker is gone"(f) {
    const { h, core, disk } = new Volume()
    const fd = h.open("/saving", CREATE)
    f.equal("the previous save", disk.commit(), 0)
    const free = h.head(Head.PAGES_LEFT)
    f.equal("write", fillAt(h, fd, 0, 3 * PAGE), 0)
    f.equal("pages in the save", takeAll(core).copies.length, 3)
    f.equal("cut during the save", resize(h, fd, 2 * PAGE), 0)
    f.equal("the disk still needs all three", h.head(Head.PAGES_LEFT), free - 3)
    endDisk(h.world)
    f.equal("one page back", h.head(Head.PAGES_LEFT), free - 2)
    // Offset the read so the bytes left in the write buffer cannot pass for an answer.
    f.equal("read past the cut", readAt(h, fd, 1, 2 * PAGE), 0)
    const bytes = bytesOf(h)
    f.equal("bytes left", bytes.length, 2 * PAGE - 1)
    const wrong = bytes.findIndex((byte, i) => byte !== 1 + ((i + 1) % 251))
    f.equal("first wrong byte", wrong, -1)
    f.equal("cut after the loss", resize(h, fd, 0), 0)
    f.equal("all pages back", h.head(Head.PAGES_LEFT), free)
    f.isWhole(h)
  },
  "somebody finds a broken table between two parts of a save, and the disk keeps all of the last one"(
    f,
  ) {
    const volume = new Volume().fill()
    const { h, core, disk } = volume
    f.equal("the save before", disk.commit(), 0)
    const [saved, count] = [onDisk(volume), h.head(Head.COMMITS)]
    volume.changeAll()
    core.parts = 0
    core.between = (parts) => {
      if (parts === 2) noteBroken(volume)
    }
    f.isTrue("the save is cut off", isCutOff(volume))
    f.equal("its parts", core.parts, 2)
    f.isTrue("so is another one", isCutOff(volume))
    f.equal("the lock", h.world.kernel.mutex.holder, 0)
    f.equal("saves since then", h.head(Head.COMMITS) - count, 0)
    f.equal("too much", differ(onDisk(volume), saved), "")
    f.equal("missing", differ(saved, onDisk(volume)), "")
  },
  "somebody finds a broken table after the last part of a save, and the disk gets all of it"(f) {
    const [whole, broken] = [new Volume().fill(), new Volume().fill()]
    broken.core.after = () => noteBroken(broken)
    for (const { disk } of [whole, broken]) f.equal("the save", disk.commit(), 0)
    f.isTrue("somebody has found it", broken.h.world.words[G.Broken] === SOME_PLACE)
    f.equal("too much", differ(onDisk(broken), onDisk(whole)), "")
    f.equal("missing", differ(onDisk(whole), onDisk(broken)), "")
  },
  "the disk Worker is lost in any part, at any step"(f) {
    const volume = new Volume().fill()
    const { h } = volume
    const { memory } = h.world.kernel
    const { at, tasks } = h.world
    for (const part of [0, PARTS]) {
      const before = copyOf(volume.tables)
      const steps = stepsOf(volume, part, Infinity)
      f.isTrue(`part ${part} has steps`, steps > CUTS)
      const every = Math.ceil(steps / CUTS)
      for (let step = 0; step < steps; step += every) {
        restore(volume.tables, before)
        stepsOf(volume, part, step)
        const judge = newWorker(memory, at, OTHER, tasks)
        repair.with(judge, DISK_OWNER)
        f.equal(`part ${part}, step ${step}: the lock`, judge.files.lock.holder, 0)
        f.equal(`part ${part}, step ${step}`, lines(broken(judge)), "")
      }
      restore(volume.tables, before)
    }
  },
}
/** As the core does it before it traps, in any Worker. */
function noteBroken({ h }: Volume): void {
  h.world.words[G.Broken] = SOME_PLACE
}
/** What a crash leaves, whatever of the last writes has got to the disk. */
const onDisk = ({ file }: Volume): string[] =>
  [true, false].flatMap((isKept) =>
    foundIn(file.crashed(() => isKept)).map((line) => `${isKept}: ${line}`),
  )
function isCutOff({ disk }: Volume): boolean {
  try {
    disk.commit()
    return false
  } catch (error) {
    if (!(error instanceof Condemned)) throw error
    return true
  }
}
class Lost extends Error {}
/** Takes this part and the one after it, and is lost after so many steps. Answers how many there were. */
function stepsOf({ h }: Volume, part: number, most: number): number {
  const { kernel, at, tasks } = h.world
  const tables = tablesOf(h.world)
  let steps = 0
  /** One that throws may still tidy up, and one that is lost doesn't. */
  let left: Tables | undefined
  const step = (): void => {
    if (steps++ < most) return
    left ??= copyOf(tables)
    throw new Lost()
  }
  const { core } = newWorker(kernel.memory, at, DISK_OWNER, tasks, step).kernel
  const disk = new DiskCore(core as RustCore)
  steps = 0
  try {
    for (const each of [part, part + 1]) disk.takePart(each, NO_LISTS)
  } catch (error) {
    if (!(error instanceof Lost)) throw error
    copyInto(tables, left!)
  }
  return steps
}

const chosen = coreNamed(process.env.LAB_CORE)
/** The build that a page gets doesn't tell its steps. */
const isLeftOut = (name: string): boolean => name.includes("at any step") && chosen === Core.RUST
stopClock()
await chooseCore(chosen, coreFile)
await runCases(cases, isLeftOut)

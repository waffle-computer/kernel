/**
 * A save whose names and files need more than one part of the disk Worker's stage. Programs change files between two parts, also
 * so fast that the save would never end, and the disk Worker may be lost in each of them.
 * `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/disk-parts.ts [CASE...]`
 */
import type { RustCore } from "../../../kernel/core/core.ts"
import { DiskCore, type Listed } from "../../../kernel/core/disk/disk.ts"
import { eachRecord, Saved } from "../../../store/log/records.ts"
import { endDisk, repair } from "../../../../../lab/combined/core/stops.ts"
import { Condemned } from "../../../kernel/tables/process.ts"
import type { Copy } from "../../../kernel/tables/disk.ts"
import { DISK_OWNER, Errno, G } from "../../../kernel/tables/layout.ts"
import { FileType } from "../../../kernel/tables/files.ts"
import {
  DentryField,
  DentryFlag,
  END,
  fileAt,
  Head,
  INLINE_NAME_WORDS,
  InodeField,
  ModeFlag,
  NAME_LENGTH,
  NO_CUT,
  ON_DISK,
  OVERFLOW_WORDS,
  OverflowField,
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
import { CREATE, differ, FILES, isSaved, lines, PAGE, Volume } from "./disk-volume.ts"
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
/** Nothing here needs nearly as many parts. */
const MOST_PARTS = 100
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
function takeAll(core: DiskCore): { records: Int32Array[]; copies: Copy[]; parts: number } {
  const records: Int32Array[] = []
  for (;;) {
    if (records.length > MOST_PARTS) throw new Error("a save without an end")
    const part = core.takePart(records.length, NO_LISTS)
    records.push(part.records)
    if (part.isLast) return { records, copies: core.frozen(), parts: records.length }
  }
}
/** What the disk has to know of the first volume, by the numbers that the files have there. */
interface Known {
  readonly inodes: ReadonlyMap<number, string>
  readonly texts: ReadonlyMap<number, string>
  /** The first page that is gone from the disk's copy of a file, where some are. */
  readonly cuts: ReadonlyMap<number, number>
  /** By the directory and the cookie. */
  readonly names: ReadonlyMap<string, string>
}
const WORD_BYTES = Int32Array.BYTES_PER_ELEMENT
const typeOf = (mode: number): number => mode >>> 16
/** So many words that begin in a row and go on in others. */
function longText({ store, at }: Tables, first: number, words: number): number[] {
  const text: number[] = []
  for (let slot = first; text.length < words;) {
    const row = at.dentry + slot * DentryField.WORDS
    const from = row + OverflowField.NAME
    const count = Math.min(OVERFLOW_WORDS, words - text.length)
    text.push(...store.subarray(from, from + count))
    slot = store[row + OverflowField.NEXT]!
  }
  return text
}
const sizeAt = ({ store }: Tables, inode: number): number => {
  const from = store.byteOffset + (inode + InodeField.SIZE) * WORD_BYTES
  return new DataView(store.buffer).getFloat64(from, true)
}
/** As it is in a record, where zeros at the end are left out. */
function inodeWords(tables: Tables, inode: number): string {
  const { store, at } = tables
  const word = (field: InodeField): number => store[inode + field]!
  const words = new Int32Array(Saved.WORDS)
  words[Saved.MODE] = word(InodeField.MODE)
  words[Saved.NLINK] = word(InodeField.NLINK)
  words[Saved.SIZE] = sizeAt(tables, inode)
  words.set(store.subarray(inode + InodeField.ATIME, inode + InodeField.SEQ), Saved.ATIME)
  words[Saved.UID] = word(InodeField.UID)
  words[Saved.GID] = word(InodeField.GID)
  if (typeOf(word(InodeField.MODE)) === FileType.DIR) {
    words[Saved.PARENT] = fileAt(store, at, word(InodeField.PARENT))
    words[Saved.COOKIE] = word(InodeField.COOKIE)
    words[Saved.COUNT] = word(InodeField.COUNT)
  } else {
    const [contents, mtime] = [InodeField.CONTENTS, InodeField.MTIME].map((field) =>
      store.subarray(inode + field, inode + field + 2),
    )
    if (contents!.join() !== mtime!.join()) words.set(contents!, Saved.CONTENTS)
    words[Saved.AUX] = word(InodeField.AUX)
  }
  return words.subarray(0, words.findLastIndex((one) => one !== 0) + 1).join(" ")
}
/** Goes through all rows, and so by none of the lists of what has changed. */
function knownIn(tables: Tables): Known {
  const { store, at } = tables
  const [inodes, texts] = [new Map<number, string>(), new Map<number, string>()]
  const [cuts, names] = [new Map<number, number>(), new Map<string, string>()]
  for (let row = 1; row < store[Head.INODE_HIGH]!; row++) {
    const inode = at.inode + row * InodeField.WORDS
    const mode = store[inode + InodeField.MODE]!
    if (mode === 0) continue
    const file = fileAt(store, at, row)
    inodes.set(file, inodeWords(tables, inode))
    if (store[inode + InodeField.CUT] !== NO_CUT) cuts.set(file, store[inode + InodeField.CUT]!)
    if (typeOf(mode) !== FileType.LINK) continue
    const words = Math.ceil(sizeAt(tables, inode) / WORD_BYTES)
    texts.set(file, longText(tables, store[inode + InodeField.DIRECT]!, words).join(" "))
  }
  for (let name = 1; name < store[Head.DENTRY_HIGH]!; name++) {
    const row = at.dentry + name * DentryField.WORDS
    const [parent, length] = [store[row + DentryField.PARENT]!, store[row + DentryField.LENGTH]!]
    if (parent === 0 || (length & DentryFlag.GONE) !== 0) continue
    const words = Math.ceil((length & NAME_LENGTH) / WORD_BYTES)
    const from = row + DentryField.NAME
    const isShort = words <= INLINE_NAME_WORDS
    const text = isShort
      ? store.subarray(from, from + words)
      : longText(tables, store[from]!, words)
    const child = store[row + DentryField.CHILD]!
    const type = typeOf(store[at.inode + child * InodeField.WORDS + InodeField.MODE]!)
    names.set(
      `${fileAt(store, at, parent)} ${store[row + DentryField.COOKIE]}`,
      `${fileAt(store, at, child)} ${(type << 16) | (length & NAME_LENGTH)} ${text.join(" ")}`,
    )
  }
  return { inodes, texts, cuts, names }
}
/** Each record that has to be in a save, when the one before it had all of `old`. */
function changedSince(old: Known, now: Known): string[] {
  const texts: string[] = []
  for (const file of old.inodes.keys()) if (!now.inodes.has(file)) texts.push(`drop ${file}`)
  for (const name of old.names.keys()) if (!now.names.has(name)) texts.push(`unname ${name}`)
  for (const [name, says] of now.names)
    if (old.names.get(name) !== says) texts.push(`name ${name} ${says}`)
  for (const [file, inode] of now.inodes) {
    if (old.inodes.get(file) === inode && !now.cuts.has(file)) continue
    texts.push(`inode ${file} ${now.cuts.get(file) ?? NO_CUT} ${inode}`)
    if (now.texts.has(file)) texts.push(`text ${file} ${now.texts.get(file)}`)
  }
  return texts.toSorted()
}
/** The pages that have to be written. Each file was filled when it was new, so those with higher numbers were changed later. */
function changedPages({ store, at }: Tables): Copy[] {
  const copies: Copy[] = []
  for (let page = 1; page < store[Head.PAGE_HIGH]!; page++) {
    const row = at.pageTable + page * PageField.WORDS
    if (store[row + PageField.STATE] !== PageState.DIRTY) continue
    const file = fileAt(store, at, store[row + PageField.INODE]!)
    copies.push({ page, file, index: store[row + PageField.INDEX]! })
  }
  return copies.toSorted((one, other) => one.file - other.file || one.index - other.index)
}
/** What is on a list, in its order. */
function listed(first: number, nextOf: (row: number) => number): number[] {
  const rows: number[] = []
  for (let row = first; row !== END; row = nextOf(row)) rows.push(row)
  return rows
}
/** The same tables once one stretch with the lock has taken everything. Rows that nobody has any more are free in the order of the lists. */
function takenAtOnce(before: Tables): Tables {
  const tables = copyOf(before)
  takeNames(tables)
  takeFiles(tables)
  takePages(tables)
  tables.store[Head.COMMITTING] = 1
  return tables
}
function takeNames({ store, at }: Tables): void {
  const rowOf = (name: number): number => at.dentry + name * DentryField.WORDS
  const free = (name: number): void => {
    store[rowOf(name) + DentryField.PARENT] = 0
    store[rowOf(name) + DentryField.NEXT] = store[Head.DENTRY_FREE]!
    store[Head.DENTRY_FREE] = name
  }
  const nextOf = (name: number): number => store[rowOf(name) + DentryField.DIRTY]!
  for (const name of listed(store[Head.DIRTY_DENTRIES]!, nextOf)) {
    const row = rowOf(name)
    const length = store[row + DentryField.LENGTH]!
    store[row + DentryField.DIRTY] = 0
    if ((length & DentryFlag.GONE) === 0) {
      store[row + DentryField.LENGTH] = length | DentryFlag.SAVED
      continue
    }
    const isLong = (length & NAME_LENGTH) > INLINE_NAME_WORDS * WORD_BYTES
    for (let slot = isLong ? store[row + DentryField.NAME]! : 0; slot !== 0;) {
      const next = store[rowOf(slot) + OverflowField.NEXT]!
      free(slot)
      slot = next
    }
    free(name)
  }
  store[Head.DIRTY_DENTRIES] = END
}
function takeFiles({ store, at }: Tables): void {
  const rowOf = (inode: number): number => at.inode + inode * InodeField.WORDS
  const nextOf = (inode: number): number => store[rowOf(inode) + InodeField.DIRTY]!
  for (const inode of listed(store[Head.DIRTY_INODES]!, nextOf)) {
    const row = rowOf(inode)
    store[row + InodeField.CUT] = NO_CUT
    if (store[row + InodeField.MODE] !== 0) {
      store[row + InodeField.DIRTY] = 0
      store[row + InodeField.FILE]! |= ON_DISK
      continue
    }
    store[row + InodeField.DIRTY] = store[Head.INODE_FREE]!
    store[Head.INODE_FREE] = inode
  }
  store[Head.DIRTY_INODES] = END
}
function takePages({ store, at }: Tables): void {
  const rowOf = (page: number): number => at.pageTable + page * PageField.WORDS
  const nextOf = (page: number): number => store[rowOf(page) + PageField.NEXT]!
  const pages = listed(store[Head.DIRTY_PAGES]!, nextOf)
  for (const page of pages) {
    const row = rowOf(page)
    if ((store[row + PageField.STATE]! & PageState.DROPPED) === 0) {
      store[row + PageField.STATE] = PageState.FROZEN
      continue
    }
    store[row + PageField.STATE] = store[row + PageField.PLACE] = 0
    store[row + PageField.NEXT] = store[Head.PAGE_FREE]!
    store[Head.PAGE_FREE] = page
    store[Head.PAGES_LEFT]!++
  }
  store[Head.DIRTY_PAGES] = END
  store[Head.DIRTY_PAGE_COUNT]! -= pages.length
  store[Head.DISK_FREE]! -= pages.length
  store[Head.PAGE_AGAIN] = 0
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
    const found = new Map<number, number>()
    for (const words of takeAll(core).records)
      eachRecord(words, {
        inode: (id, _cut, from, start) => void found.set(id, from[start + Saved.MODE]!),
        drop() {},
        unname() {},
        name() {},
        text() {},
        placed() {},
      })
    for (const [file, mode] of expected) f.equal("saved mode", found.get(file), mode)
  },
  "all parts together take what has changed since the last save"(f) {
    const volume = new Volume().fill()
    f.equal("the save before", volume.disk.commit(), 0)
    const saved = knownIn(volume.tables)
    volume.changeAll()
    const before = copyOf(volume.tables)
    const want = changedSince(saved, knownIn(before))
    const pages = changedPages(before)
    const { records, copies, parts } = takeAll(volume.core)
    f.isTrue(`more than three parts, and not ${parts}`, parts > 3)
    const got = textsOf(records)
    f.equal("records", got.length, want.length)
    f.equal("too much", differ(got, want), "")
    f.equal("missing", differ(want, got), "")
    f.equal("all records, each as often as it has to be", got.join("\n") === want.join("\n"), true)
    f.isTrue(`pages to write, and not ${pages.length}`, pages.length > FILES / 10)
    f.equal("pages", JSON.stringify(copies), JSON.stringify(pages))
    const places = new Set(copies.map(({ file, index }) => `${file}/${index}`))
    f.equal("places in files", places.size, copies.length)
    const [now, expected] = [copyOf(volume.tables), takenAtOnce(before)]
    for (const tables of [now, expected]) {
      clearSaved(tables)
      clearOldLinks(tables)
    }
    f.equal("the tables", lines(differences(now, expected)), "")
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
const onDisk = ({ file, h }: Volume): string[] =>
  [true, false].flatMap((isKept) => {
    const crashed = file.crashed(() => isKept)
    return foundIn(crashed, h.world).map((line) => `${isKept}: ${line}`)
  })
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

/**
 * Calls that need something which only the disk has: names, pages, or room for more. Here is a real disk volume in the same Worker,
 * which answers where a program would sleep. In a process of its own:
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/needs.ts [CASE...]`.
 */
import { Open } from "../../../kernel/abi/wire.ts"
import { FIRST_PROCESS_LOAD } from "../../../kernel/core-ts/combined/kernel/memory.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import {
  DISK_OWNER,
  Disposition,
  Errno,
  Head,
  LoadField,
  LoadState,
  loseDisk,
  Signal,
  type Sizes,
} from "../core.ts"
import { NearDisk } from "../late/near-disk.ts"
import { newWorker, stopClock, WORKER, worldOn } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { CheckedCore } from "./checked.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import {
  access,
  bytesOf,
  chdir,
  chmod,
  fill,
  link,
  list,
  mkdir,
  moved,
  open,
  parking,
  readAt,
  readlink,
  rename,
  resize,
  rmdir,
  setTimes,
  stat,
  symlink,
  truncate,
  unlink,
  write,
} from "./programs.ts"
import { Program } from "./program.ts"
import { chooseCore } from "./version.ts"

const chosen = coreNamed(process.env.LAB_CORE)
const PAGE_BYTES = 4096
/** A call never asks so often. */
const MOST_PARKS = 5000
/** What a program's dispatcher answers after a handler. */
const RAN = 1

/** A file that the browser can no longer read. */
class BadFile extends MemoryFile {
  isBad = false
  override read(into: Uint8Array, place: { at: number }): number {
    if (this.isBad) throw new Error("this place cannot be read")
    return super.read(into, place)
  }
}
/** A small system whose files are on a disk. It forgets everything that it can before each call that is tried. */
class Cold {
  readonly file = new BadFile()
  readonly h: Hand
  readonly near: NearDisk
  /** How often the last call slept. */
  parks = 0
  constructor(
    private readonly f: Findings,
    sizes?: Sizes,
  ) {
    const disks: NearDisk[] = []
    const world = worldOn((memory, at) => {
      disks.push(new NearDisk(memory, at, false, this.file))
    }, sizes)
    this.near = disks[0]!
    this.h = new Hand(false).with(world)
  }
  get question(): number {
    return Head.LOADS + (FIRST_PROCESS_LOAD + this.h.task.slot) * LoadField.WORDS
  }
  get words(): Int32Array {
    return this.h.world.files.w
  }
  /** What the disk does when it is woken. */
  serve(): void {
    const { disk } = this.near
    disk.serveLoads()
    if (this.isToSave) disk.commit()
  }
  get isAsked(): boolean {
    return this.words[this.question + LoadField.STATE] === LoadState.ASKED
  }
  /** Something waits for the disk Worker to save everything. */
  get isToSave(): boolean {
    return this.words[Head.SYNC_WANT] !== this.words[Head.SYNC_DONE]
  }
  /** The disk Worker is gone, as the page finds out. */
  lose(): void {
    const { at, kernel } = this.h.world
    loseDisk(this.words, at, DISK_OWNER + 1)
    kernel.wakeDiskWaiters()
  }
  /** From now on the disk has no room for more. `isNews`: something has changed since it found that out. */
  fillUp(isNews: boolean): void {
    const { words } = this
    this.near.disk.commit()
    words[Head.FULL] = Errno.NOSPC
    words[Head.FULL_AT] = words[Head.CHANGES]! - Number(isNews)
  }
  /** An answer to the question of the program, without anything behind it. */
  answer(errno = 0): void {
    const { words, question } = this
    this.f.isTrue("the program has a question", this.isAsked)
    words[question + LoadField.ERRNO] = errno
    words[question + LoadField.STATE] = LoadState.DONE
    this.h.world.kernel.wakeDiskWaiters()
  }
  look(path: string): ReturnType<Hand["look"]> {
    this.f.equal(
      `stat ${path}`,
      this.try((h) => stat(h, path)),
      0,
    )
    return this.h.look(path)
  }
  /** What a call answers, when `park` runs wherever it would sleep. */
  try(call: (h: Hand) => number, park = (): void => this.serve()): number {
    this.parks = 0
    const { words } = this
    const woken = words[Head.DISK_WAKE]
    parking.park = () => {
      if (++this.parks > MOST_PARKS) throw new Error("it asks for ever")
      this.f.isTrue("it waits for nothing", this.isAsked || this.isToSave)
      this.f.isTrue("nobody has woken the disk Worker", words[Head.DISK_WAKE] !== woken)
      park()
    }
    try {
      return call(this.h)
    } finally {
      parking.park = undefined
    }
  }
  gives(what: string, call: (h: Hand) => number, want: number, park?: () => void): void {
    this.f.equal(what, this.try(call, park), want)
  }
  /** The same with nothing in memory that can leave it. The call has to wait for that, and has to be made in Rust all the same. */
  cold(what: string, call: (h: Hand) => number, want: number, park?: () => void): void {
    const { f, h } = this
    const { core } = h.world.kernel
    this.near.forget()
    if (core instanceof CheckedCore) core.tally.clear()
    this.gives(what, call, want, park)
    f.isTrue(`${what}: it waited for nothing`, this.parks > 0)
    f.equal(`${what}: the question that is left`, this.words[this.question + LoadField.STATE], 0)
    if (!(core instanceof CheckedCore)) return
    const missed = Object.entries(core.tally.calls).filter(([, { missed }]) => missed > 0)
    f.equal(`${what}: went on in TypeScript`, missed.map(([name]) => name).join(), "")
  }
}

/** To read, write and run a file, for `access`. */
const ALL_THREE = 7
/** Calls after each other, all of them by root. */
const STEPS: Readonly<Record<string, (h: Hand) => number>> = {
  stat: (h) => stat(h, "/home/u/pub/deep/er"),
  "stat through a link": (h) => stat(h, "/homel/pub/deep"),
  "stat of nothing": (h) => stat(h, "/home/u/pub/nothing"),
  "stat below a file": (h) => stat(h, "/home/u/file/x"),
  access: (h) => access(h, "/home/u/file", 4),
  "access to run it": (h) => access(h, "/home/u/file", ALL_THREE),
  readlink: (h) => readlink(h, "/open/slash"),
  chmod: (h) => chmod(h, "/home/u/ro", 0o600),
  "set times": (h) => setTimes(h, "/home/u/group"),
  mkdir: (h) => mkdir(h, "/home/u/pub/deep/new"),
  "mkdir again": (h) => mkdir(h, "/home/u/pub/deep/new"),
  "mkdir below nothing": (h) => mkdir(h, "/home/u/pub/nothing/new"),
  symlink: (h) => symlink(h, "../file", "/home/u/pub/way"),
  "stat through the new link": (h) => stat(h, "/home/u/pub/way"),
  link: (h) => link(h, "/home/u/file", "/home/v/second"),
  "link to a name that is there": (h) => link(h, "/home/u/ro", "/home/v/second"),
  "rename to another directory": (h) => rename(h, "/home/u/ro", "/home/v/ro"),
  "rename over a file": (h) => rename(h, "/home/v/ro", "/home/u/group"),
  "rename a directory": (h) => rename(h, "/home/u/pub/deep/er", "/home/v/er"),
  "rename a directory into itself": (h) => rename(h, "/home/u/pub", "/home/u/pub/deep/in"),
  "rename over a directory with names": (h) => rename(h, "/home/v/er", "/home/u/pub"),
  "rename nothing": (h) => rename(h, "/home/u/nothing", "/home/v/nothing"),
  "rmdir of one with names": (h) => rmdir(h, "/home/u/pub"),
  rmdir: (h) => rmdir(h, "/home/u/pub/deep/new"),
  "rmdir of a file": (h) => rmdir(h, "/home/u/file"),
  unlink: (h) => unlink(h, "/home/v/second"),
  "unlink a directory": (h) => unlink(h, "/home/u/pub"),
  "unlink nothing": (h) => unlink(h, "/home/v/second"),
  truncate: (h) => truncate(h, "/home/u/file", 5000),
  "truncate to make it longer": (h) => truncate(h, "/home/u/file", 9000),
  chdir: (h) => chdir(h, "/home/u/pub"),
  "stat from there": (h) => stat(h, "deep/../../file"),
}
/** What is in the system afterwards. */
const LOOKED_AT = [
  "/home/u/file",
  "/home/u/group",
  "/home/u/ro",
  "/home/u/pub/way",
  "/home/u/pub/deep",
  "/home/u/pub/deep/new",
  "/home/v/er",
  "/home/v/second",
] as const
function seenAt(h: Hand, path: string): string {
  const errno = stat(h, path)
  if (errno !== 0) return `errno ${errno}`
  const { type, mode, nlink, size, uid, gid } = h.look(path)
  return [type, mode, nlink, size, uid, gid].join()
}
/** Opens a file that must not be there before. */
const opensNew =
  (path: string) =>
  (h: Hand): number =>
    open(h, path, Open.CREAT | Open.EXCL)

const ENTRY_BYTES = 24
/** The names in what a list has told. */
function namesIn(bytes: Uint8Array): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  const names: string[] = []
  for (let at = 0; at + ENTRY_BYTES <= bytes.length;) {
    const length = view.getUint32(at + 16, true)
    const name = bytes.subarray(at + ENTRY_BYTES, at + ENTRY_BYTES + length)
    names.push(new TextDecoder().decode(name))
    at += ENTRY_BYTES + length
  }
  return names.join()
}

/** What can be missing, and a call that needs it. */
const MISSING: Readonly<Record<string, readonly [(cold: Cold) => void, (h: Hand) => number]>> = {
  names: [(cold) => cold.near.forget(), (h) => stat(h, "/home/u/pub")],
  room: [(cold) => cold.fillUp(true), (h) => resize(h, 0, 1_000_000)],
}
/** Makes the call in a Worker where `act` runs once, at the first moment after so many steps when nobody has the lock and `act` can. */
function callWith(
  cold: Cold,
  steps: number,
  call: (h: Hand) => number,
  act: () => boolean,
): { answer: number; hasActed: boolean } {
  const { h } = cold
  const { world } = h
  let left = steps
  let hasActed = false
  const step = (): void => {
    if (hasActed || left-- > 0 || world.files.lock.holder !== 0) return
    hasActed = true
    hasActed = act()
  }
  h.with(newWorker(world.kernel.memory, world.at, WORKER, world.tasks, step))
  const answer = cold.try(call)
  h.with(world)
  return { answer, hasActed }
}

const cases: Cases = {
  "names that are only on the disk are there for every call with a path"(f) {
    const warm = new Hand(false)
    const cold = new Cold(f)
    for (const [what, step] of Object.entries(STEPS)) cold.cold(what, step, step(warm))
    for (const path of LOOKED_AT) {
      cold.near.forget()
      let seen = ""
      cold.try((h) => {
        seen = seenAt(h, path)
        return 0
      })
      f.equal(path, seen, seenAt(warm, path))
    }
    f.isTrue("directories that came back", cold.near.disk.names.brought > LOOKED_AT.length)
    f.isWhole(cold.h)
  },
  "an open finds, makes and cuts a file in a directory that is only on the disk"(f) {
    const cold = new Cold(f)
    cold.cold("to read", (h) => open(h, "/home/u/file"), 0)
    cold.cold("a new one", (h) => open(h, "/home/u/pub/new", Open.CREAT), 1)
    cold.cold("one that must not be there", opensNew("/home/u/pub/new"), -Errno.EXIST)
    cold.cold("a new one that must not be there", opensNew("/home/u/pub/newer"), 2)
    cold.cold("to cut it", (h) => open(h, "/home/u/file", Open.TRUNC), 3)
    f.equal("its size", cold.look("/home/u/file").size, 0)
    cold.cold("nothing", (h) => open(h, "/home/u/pub/nothing"), -Errno.NOENT)
    f.isWhole(cold.h)
  },
  "a list has the names of a directory that left memory while it was open"(f) {
    const cold = new Cold(f)
    const warm = new Hand(false)
    const names = (h: Hand): string => {
      f.equal("its answer", list(h, 0), 0)
      return namesIn(bytesOf(h))
    }
    for (const h of [warm, cold.h]) cold.gives("open", () => open(h, "/home/u", Open.DIRECTORY), 0)
    let found = ""
    const lists = (h: Hand): number => {
      found = names(h)
      return 0
    }
    cold.cold("list", lists, 0)
    f.equal("names", found, names(warm))
    f.isWhole(cold.h)
  },
  "a file whose last page is only on the disk is cut in the middle of it"(f) {
    for (const how of ["path", "descriptor"] as const) {
      const cold = new Cold(f)
      const { h } = cold
      const fd = cold.try(() => open(h, "/open/long", Open.CREAT))
      f.equal("write", fill(h, fd, 3 * PAGE_BYTES), 0)
      const cut = PAGE_BYTES + 100
      const call = (size: number): number =>
        how === "path" ? truncate(h, "/open/long", size) : resize(h, fd, size)
      cold.cold(`cut by its ${how}`, () => call(cut), 0)
      cold.cold(`longer again by its ${how}`, () => call(2 * PAGE_BYTES), 0)
      cold.gives("read", () => readAt(h, fd, 0, 3 * PAGE_BYTES), 0)
      const bytes = bytesOf(h)
      f.equal("its size", bytes.length, 2 * PAGE_BYTES)
      const isRight = bytes.every((byte, at) => byte === (at < cut ? 1 + (at % 251) : 0))
      f.isTrue("the bytes up to the cut, and zeros after it", isRight)
      f.isWhole(h)
    }
  },
  "another thread puts another file in the place of the one that the disk brings a page of"(f) {
    const cold = new Cold(f)
    const { h } = cold
    const [first, second] = ["/open/first", "/open/second"] as const
    for (const [fd, path] of [second, first].entries()) {
      cold.gives("open", () => open(h, path, Open.CREAT), fd)
      f.equal("write", fill(h, fd, 2 * PAGE_BYTES), 0)
    }
    const swap = (): void => {
      cold.serve()
      if (cold.parks > 1) return
      f.equal("dup by the other thread", h.world.calls.dup(h.task, 0, 1, true, false), 1)
    }
    cold.cold("cut", () => resize(h, 1, 100), 0, swap)
    f.equal("the first file", cold.look(first).size, 100)
    f.equal("the second file", cold.look(second).size, 2 * PAGE_BYTES)
    f.isWhole(h)
  },
  "the disk cannot read the names or the page"(f) {
    const cold = new Cold(f)
    const { h, file } = cold
    const fd = cold.try(() => open(h, "/open/long", Open.CREAT))
    f.equal("write", fill(h, fd, 2 * PAGE_BYTES), 0)
    const whenBad = (what: string, call: (h: Hand) => number): void => {
      cold.near.forget()
      file.isBad = true
      cold.gives(what, call, Errno.IO)
      f.isTrue(`${what}: it never asked`, cold.parks > 0)
      file.isBad = false
    }
    whenBad("stat", (h) => stat(h, "/home/u/pub"))
    whenBad("rename", (h) => rename(h, "/open/long", "/home/u/pub/long"))
    whenBad("resize", (h) => resize(h, fd, 100))
    cold.cold("once it can", (h) => resize(h, fd, 100), 0)
    f.isWhole(h)
  },
  "the disk is gone before the call or while it waits"(f) {
    const cold = new Cold(f)
    const { h } = cold
    cold.near.forget()
    cold.gives(
      "while it waits",
      (h) => stat(h, "/home/u/pub"),
      Errno.IO,
      () => cold.lose(),
    )
    f.equal("waits", cold.parks, 1)
    for (const path of ["/home/u/new", "/new"]) {
      cold.gives(`mkdir ${path}`, (h) => mkdir(h, path), Errno.IO)
      f.equal(`waits for ${path}`, cold.parks, 0)
    }
    cold.gives("a name that is in memory", (h) => stat(h, "/open"), 0)
    f.isWhole(h)
  },
  "names and rows that never come end the call"(f) {
    const cold = new Cold(f)
    cold.near.forget()
    const nothing = (): void => cold.answer()
    cold.gives("names", (h) => stat(h, "/home/u/pub"), Errno.NOMEM, nothing)
    f.equal("so many questions", cold.parks, 4096)
    const crowded = new Cold(f)
    const { h, words } = crowded
    // As if every row were in use.
    const [free, high] = [words[Head.INODE_FREE]!, words[Head.INODE_HIGH]!]
    words[Head.INODE_FREE] = 0
    words[Head.INODE_HIGH] = h.world.at.inodes
    const without = (h: Hand): number => mkdir(h, "/open/new")
    crowded.gives("rows", without, Errno.NOSPC, () => crowded.answer())
    f.equal("so many questions for rows", crowded.parks, 64)
    words[Head.INODE_FREE] = free
    words[Head.INODE_HIGH] = high
    f.isWhole(h)
  },
  "somebody else's question is answered before the call asks its own"(f) {
    const cold = new Cold(f)
    const { words, question } = cold
    const leave = (errno: number) => (): void => {
      // The first answer is for a call that a signal has ended.
      if (cold.parks === 1) return cold.answer(errno)
      cold.serve()
    }
    for (const errno of [0, -Errno.IO]) {
      cold.near.forget()
      words[question + LoadField.INODE] = 1
      words[question + LoadField.FIRST] = 0
      words[question + LoadField.COUNT] = 1
      words[question + LoadField.STATE] = LoadState.ASKED
      cold.gives(`after ${errno}`, (h) => stat(h, "/home/u/pub"), 0, leave(errno))
      f.isTrue("it asked for its own", cold.parks > 1)
    }
    f.isWhole(cold.h)
  },
  "more files than there are rows, and more unsaved pages than there is room for"(f) {
    const ROWS = 256
    const cold = new Cold(f, { rows: ROWS, pages: 128 })
    const { h } = cold
    let waits = 0
    const makes = (what: string, call: (h: Hand) => number, want: number): void => {
      cold.gives(what, call, want)
      waits += cold.parks
    }
    makes("a directory for them", (h) => mkdir(h, "/many"), 0)
    for (let i = 0; i < 3 * ROWS; i++) {
      if (i % 32 === 0) makes(`directory ${i}`, (h) => mkdir(h, `/many/${i >> 5}`), 0)
      makes(`file ${i}`, (h) => symlink(h, `text ${i}`, `/many/${i >> 5}/${i}`), 0)
    }
    f.isTrue("it waited for rows", waits > 0)
    waits = 0
    const fd = cold.try((h) => open(h, "/open/long", Open.CREAT))
    for (let i = 0; i < 64; i++) {
      makes(`write ${i}`, (h) => fill(h, fd, 5 * PAGE_BYTES), 0)
      f.equal(`its count ${i}`, moved(h), 5 * PAGE_BYTES)
    }
    f.isTrue("it waited for pages", waits > 0)
    f.equal("the size", cold.look("/open/long").size, 64 * 5 * PAGE_BYTES)
    cold.cold("a text that has left", (h) => readlink(h, "/many/3/100"), 0)
    f.isWhole(h)
  },
  "a full disk is asked again only when something has changed"(f) {
    const cold = new Cold(f)
    const { h, words } = cold
    const fd = cold.try((h) => open(h, "/open/long", Open.CREAT))
    const adds: Readonly<Record<string, (h: Hand) => number>> = {
      "a write": (h) => fill(h, fd, 100),
      "a long write": (h) => fill(h, fd, 5 * PAGE_BYTES),
      "a directory": (h) => mkdir(h, "/open/d/new"),
      "a link": (h) => symlink(h, "text", "/open/d/link"),
      "a second name": (h) => link(h, "/open/a", "/open/d/a"),
      "another name": (h) => rename(h, "/open/b", "/open/d/b"),
      "a new file": (h) => (open(h, "/open/d/file", Open.CREAT) >= 0 ? 0 : Errno.NOSPC),
      "a longer file": (h) => resize(h, fd, 1_000_000),
      "a longer file by its path": (h) => truncate(h, "/open/long", 2_000_000),
    }
    for (const [what, add] of Object.entries(adds)) {
      cold.fillUp(false)
      cold.gives(`${what}, when nothing has changed`, add, Errno.NOSPC)
      f.equal(`${what}, waits for that`, cold.parks, 0)
      cold.fillUp(true)
      cold.gives(`${what}, when the disk looks again`, add, 0)
      f.isTrue(`${what}: it never asked`, cold.parks > 0)
      f.equal(`${what}: the disk has room again`, words[Head.FULL], 0)
    }
    const takes: typeof adds = {
      "a shorter file": (h) => resize(h, fd, 10),
      "an empty file": (h) => truncate(h, "/open/long", 0),
      "one name less": (h) => unlink(h, "/open/d/a"),
      "one directory less": (h) => rmdir(h, "/open/d/new"),
    }
    for (const [what, take] of Object.entries(takes)) {
      cold.fillUp(false)
      cold.gives(what, take, 0)
      f.equal(`${what}, waits for that`, cold.parks, 0)
    }
    cold.fillUp(false)
    words[Head.COMMITTING] = 1
    cold.gives("a save is on its way", (h) => mkdir(h, "/open/d/newer"), 0)
    f.isTrue("it waited for that save", cold.parks > 0)
    cold.fillUp(true)
    cold.file.isDiskFull = true
    cold.gives("there is still no room", (h) => mkdir(h, "/open/d/newest"), Errno.NOSPC)
    f.equal("it asked once", cold.parks, 1)
    f.isWhole(h)
  },
  // Each of them keeps a row in memory until it is saved, and without rows nobody can look into a directory that is on the disk.
  "after any number of renames on a full disk, a file in a directory that has left memory can be deleted"(
    f,
  ) {
    const FILES = 100
    const cold = new Cold(f, { rows: 1024 })
    const { h } = cold
    for (const directory of ["/open/d", "/open/d/deep"]) {
      cold.try((h) => mkdir(h, directory))
      for (let i = 0; i < FILES; i++)
        cold.gives(`file ${i}`, (h) => symlink(h, "text", `${directory}/${i}`), 0)
    }
    cold.near.forget()
    cold.look("/open")
    cold.file.isDiskFull = true
    cold.gives("the first one", (h) => rename(h, "/open/a", "/open/aa"), 0)
    f.isTrue("the disk takes nothing", cold.near.disk.commit() !== 0)
    let [from, to] = ["/open/aa", "/open/ab"]
    let renames = 0
    let answer = 0
    for (; answer === 0 && renames < 4 * h.world.at.dentries; renames++) {
      answer = cold.try((h) => rename(h, from, to))
      ;[from, to] = [to, from]
    }
    f.equal("the last rename", answer, Errno.NOSPC)
    f.isTrue(`renames: ${renames}`, renames > h.world.at.dentries / 2)
    cold.gives("a list needs no room", (h) => stat(h, "/open/d/nothing"), Errno.NOENT)
    f.isTrue("it had to come from the disk", cold.parks > 0)
    cold.gives("delete", (h) => unlink(h, "/open/d/50"), 0)
    cold.file.isDiskFull = false
    cold.near.disk.commit()
    cold.gives("a rename, with room again", (h) => rename(h, to, from), 0)
    f.isWhole(h)
  },
  "a signal comes while a call waits for names, and the call goes on"(f) {
    const cold = new Cold(f)
    const { h } = cold
    const { kernel } = h.world
    const program = new Program(h)
    kernel.dispose(h.task.slot, Signal.INT, Disposition.Handle, false)
    let handled = 0
    program.place.seat.dispatch = () => {
      if (kernel.claimSignal(h.task.slot) !== Signal.INT) return 0
      handled++
      return RAN
    }
    let parks = 0
    program.onPark = () => {
      if (++parks === 1) kernel.kill(h.task.pid, Signal.INT)
      else cold.serve()
    }
    cold.near.forget()
    f.equal("stat", program.stat("/home/u/pub"), 0)
    f.equal("handlers that ran", handled, 1)
    f.isTrue("it waited on", parks > 1)
    f.isWhole(h)
  },
  "the disk answers at any step of a call that waits for it, and nobody sleeps after that"(f) {
    for (const [what, [prepare, call]] of Object.entries(MISSING)) {
      const cold = new Cold(f)
      cold.try((h) => open(h, "/open/long", Open.CREAT))
      const act = (): boolean => {
        if (!cold.isAsked && !cold.isToSave) return false
        cold.serve()
        return true
      }
      for (let steps = 0, isThrough = false; !isThrough; steps++) {
        prepare(cold)
        const { answer, hasActed } = callWith(cold, steps, call, act)
        f.equal(`${what}, after ${steps} steps`, answer, 0)
        isThrough = !hasActed
        if (steps === 0) f.isTrue(`${what}: the disk was never asked`, hasActed)
        f.equal("cut it again", resize(cold.h, 0, 0), 0)
      }
      f.isWhole(cold.h)
    }
  },
  "the disk is lost at any step of a call that waits for it, and nobody sleeps after that"(f) {
    for (const [what, [prepare, call]] of Object.entries(MISSING))
      for (let steps = 0, isThrough = false; !isThrough; steps++) {
        const cold = new Cold(f)
        cold.try((h) => open(h, "/open/long", Open.CREAT))
        prepare(cold)
        const { answer, hasActed } = callWith(cold, steps, call, () => {
          cold.lose()
          return true
        })
        f.isTrue(`${what}, after ${steps} steps: ${answer}`, answer === 0 || answer === Errno.IO)
        isThrough = !hasActed
        if (steps === 0) f.equal(`${what}, when it is gone already`, answer, Errno.IO)
        f.isWhole(cold.h)
      }
  },
}
/** What TypeScript gets wrong. That core is a copy that goes when the last call is in Rust, so it stays as it is. */
const ONLY_IN_RUST: ReadonlySet<string> = new Set([
  "after any number of renames on a full disk, a file in a directory that has left memory can be deleted",
])
/** The build that a page gets doesn't tell its steps. */
const isLeftOut = (name: string): boolean =>
  (name.includes("at any step") && chosen === Core.RUST) ||
  (ONLY_IN_RUST.has(name) && chosen === Core.TYPESCRIPT)

stopClock()
await chooseCore(chosen, coreFile)
await runCases(cases, isLeftOut)

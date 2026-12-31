/**
 * Long writes into files, and what others do in the middle of them. The kernel takes pages, JavaScript copies the bytes of the
 * program into them without the lock, and then the kernel puts them into the file as one change. So what others do in between
 * comes before all of the write, and one that is cut short leaves the file as it was. In a process of its own:
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/long-writes.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { repair } from "../../../../../lab/combined/core/stops.ts"
import { GONE as LEFT } from "../../../kernel/abi/calls.ts"
import { LEAVE } from "../../../kernel/abi/trap.ts"
import { FdFlag, Open, Signal, SignalMode, Whence } from "../../../kernel/abi/wire.ts"
import { Making } from "../../../kernel/core/making.ts"
import { DiskCore } from "../../../kernel/core/disk/disk.ts"
import type { Copy } from "../../../kernel/tables/disk.ts"
import {
  END,
  fileAt,
  InodeField,
  LONG_WRITE_PAGES,
  MountField,
  PAGE,
  PageField,
  PageState,
  DIRECT_PAGES as DIRECT,
  FIRST_VOLUME,
  Head,
} from "../../../kernel/tables/store.ts"
import { Change } from "../../../kernel/tables/watches.ts"
import { Index } from "../../../store/disk/index.ts"
import type { Helpers } from "../../../store/disk/helpers.ts"
import { Tree } from "../../../store/disk/tree.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { Errno, P } from "../../../kernel/tables/layout.ts"
import { mountRow } from "../../../kernel/tables/mounts.ts"
import { copyOf, restore, tablesOf } from "../compared-tables.ts"
import {
  AT_CWD,
  diskWorker,
  keepInMemory,
  makeWorld,
  newWorker,
  OTHER,
  stopClock,
  WORKER,
  type World,
} from "../world.ts"
import { HostSignals } from "../host-signals.ts"
import { Core, coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { CheckedCore, TimedCore } from "./checked.ts"
import { ColdFile } from "./cold-file.ts"
import {
  answerAll,
  type Cases,
  type Findings,
  hearOf,
  isInRust,
  onWaits,
  runCases,
  whileCopying,
} from "./findings.ts"
import { BUFFER, type Piece, Program, threadsMemory } from "./program.ts"
import { childOf, secondThread, thread } from "./relatives.ts"
import { Dice } from "./dice.ts"
import { chooseCore, diskCore } from "./version.ts"

const PATH = "/open/long"
/** The memory of a program, in pages of 64 KiB. */
const MEMORY = 10
const MOST_SIZE = 200_000
/** So much of what went before is told with a mistake. */
const MOST_TOLD = 12
/** With as few pages as here, one step of a write has no more. */
const STEP = 16 * PAGE
/** Three of those, the last one not whole. */
const PARTS_LENGTH = 160_000
/** What the dispatcher of a program says after a handler with `SA_RESTART`. */
const RAN_AND_RESTARTS = 1 | 2
const [OLD, NEW, THEIRS, GONE] = [0x4f, 0x4e, 0x54, 0xee] as const

/**
 * Runs `act` in the middle of `write`. When there are several copies, it is after the one with the number `which`. Answers whether
 * it came to that.
 */
function inTheMiddleOf(write: () => void, act: () => void, which = 1): boolean {
  let copies = 0
  whileCopying(write, () => {
    if (++copies === which) act()
  })
  return copies >= which
}

/** What has to be in the file, and where the position is that both programs share. */
class Model {
  bytes = new Uint8Array(0)
  position = 0
  put(at: number, from: Uint8Array): void {
    this.resize(Math.max(this.bytes.length, at + from.length))
    this.bytes.set(from, at)
  }
  resize(size: number): void {
    const bytes = new Uint8Array(size)
    bytes.set(this.bytes.subarray(0, size))
    this.bytes = bytes
  }
}
const isSame = (one: Uint8Array, other: Uint8Array): boolean => Buffer.compare(one, other) === 0
/** Where a write goes. */
const Way = {
  POSITION: "at the position",
  END: "at the end",
  /** Through an open file that only the first program has. */
  ALONE: "at the end, alone",
  PLACE: "at a place",
} as const
type Way = (typeof Way)[keyof typeof Way]
interface Write {
  readonly way: Way
  readonly place: number
  readonly bytes: Uint8Array
  /** How many pieces the list has. */
  readonly pieces: number
}

/** A program, and its child in another Worker. Both have the same file open three times. */
class Team {
  readonly model = new Model()
  /** What was done, for whoever has to find out why something is wrong. */
  readonly done: string[] = []
  readonly one: Program
  readonly two: Program
  readonly position: number
  readonly end: number
  readonly alone: number
  readonly look: number
  constructor(
    private readonly f: Findings,
    readonly h: Hand,
    readonly memory = MEMORY,
  ) {
    const { world } = h
    const { kernel, at, tasks } = world
    this.one = new Program(h, memory)
    this.two = new Program(h.with(newWorker(kernel.memory, at, OTHER, tasks)), memory)
    h.with(world)
    this.position = h.open(PATH, { flags: Open.CREAT, write: true })
    this.end = h.open(PATH, { write: true, appends: true })
    this.look = h.open(PATH)
    this.two.by = childOf(h, h.task, OTHER)
    this.alone = h.open(PATH, { write: true, appends: true })
  }
  /** The program makes this call, and it has to write everything. */
  write(program: Program, { way, place, bytes, pieces }: Write): void {
    program.bytes.set(bytes, BUFFER)
    const each = Math.ceil(bytes.length / pieces)
    const list = Array.from({ length: pieces }, (_, index): Piece => {
      const from = Math.min(index * each, bytes.length)
      return [BUFFER + from, Math.min(each, bytes.length - from)]
    })
    program.list(...list)
    const errno =
      way === Way.PLACE ? program.writeAt(this.position, place) : program.write(this.fdOf(way))
    this.f.equal(`${bytes.length} bytes ${way}`, errno, 0)
    this.f.equal(`${bytes.length} bytes ${way}, the count`, program.moved, bytes.length)
  }
  private fdOf(way: Way): number {
    if (way === Way.ALONE) return this.alone
    return way === Way.END ? this.end : this.position
  }
  /** What that is in one piece. */
  expect({ way, place, bytes, pieces }: Write): void {
    const { model, done } = this
    const where = way === Way.PLACE ? place : "the start"
    done.push(`${bytes.length} bytes ${way}, ${where} of ${model.position}, in ${pieces}`)
    if (way === Way.PLACE) return model.put(place, bytes)
    if (way !== Way.POSITION) return model.put(model.bytes.length, bytes)
    model.put(model.position, bytes)
    model.position += bytes.length
  }
  byOne(write: Write): void {
    this.write(this.one, write)
    this.expect(write)
  }
  byTwo(write: Write): void {
    this.write(this.two, write)
    this.expect(write)
  }
  seek(place: number): void {
    this.done.push(`seek ${place}`)
    this.f.equal("the seek", this.two.seekTo(this.position, place), 0)
    this.model.position = place
  }
  resize(size: number): void {
    this.done.push(`resize ${size}`)
    this.f.equal("the new size", this.two.resize(this.position, size), 0)
    this.model.resize(size)
  }
  /** Once the Worker of the first program is gone, `heir` is the one of the other program, which looks then. */
  positionOf(fd: number, heir?: World): number {
    const { task, world } = this.h
    if (heir) return heir.by.seek(this.two.by!, fd, 0, Whence.CUR)
    return world.by.seek(task, fd, 0, Whence.CUR)
  }
  contents(heir?: World): Uint8Array {
    const { look } = this
    const reader = heir ? this.two : this.one
    this.f.equal("the seek to the start", reader.seekTo(look, 0), 0)
    reader.list([BUFFER, this.memory * 65536 - BUFFER])
    this.f.equal("the read", reader.read(look), 0)
    return reader.bytes.slice(BUFFER, BUFFER + (reader.moved ?? 0))
  }
  compare(what: string, heir?: World): void {
    const { f, h, model, position } = this
    const got = this.contents(heir)
    f.equal(`${what}: the size`, got.length, model.bytes.length)
    if (!isSame(got, model.bytes)) {
      const wrong = got.findIndex((byte, index) => byte !== model.bytes[index])
      const last = this.done.slice(-MOST_TOLD).join("; ")
      f.equal(`${what}, after ${last}: the first wrong byte`, wrong, -1)
      f.equal("that byte", got[wrong], model.bytes[wrong])
    }
    f.equal(`${what}: the position`, this.positionOf(position, heir), model.position)
    f.isWhole(h)
  }
}
const bytesOf = (byte: number, length: number): Uint8Array => new Uint8Array(length).fill(byte)
const long = (way: Way, length: number, place = 0, byte: number = NEW): Write => ({
  way,
  place,
  bytes: bytesOf(byte, length),
  pieces: 1,
})

/** Nothing here needs nearly as many parts. */
const MOST_PARTS = 100
/** A save ends here also when the core never says that a part was the last one. */
class Ending extends DiskCore {
  override takePart(...[before, names]: Parameters<DiskCore["takePart"]>) {
    if (before > MOST_PARTS) throw new Error("a save without an end")
    return super.takePart(before, names)
  }
}
/** A page that is being saved, with the bytes that it had when it was frozen. */
interface Frozen extends Copy {
  readonly bytes: Uint8Array
}
const placeIn = ({ file, index }: Pick<Copy, "file" | "index">): string => `${file}/${index}`
/** Takes what has changed and settles it as the disk Worker does. The pages stay frozen until `finish`, which copies them. */
class Disk {
  private readonly changes: Helpers["changes"]
  private readonly saved = new Map<string, Uint8Array>()
  private frozen: readonly Frozen[] = []
  constructor(
    private readonly f: Findings,
    private readonly h: Hand,
  ) {
    const { kernel, at, store: w } = h.world
    const { side, kernel: owner } = diskWorker(
      kernel.memory,
      at,
      (table) => new Ending(diskCore(table)),
    )
    const { mutex: lock } = owner
    const locked = <T>(work: () => T): T => {
      lock.take()
      try {
        return work()
      } finally {
        lock.drop()
      }
    }
    // The test copies the pages itself, so nobody asks for the tree or the file.
    const [index, file] = [new Index(Tree.inMemory()), new MemoryFile()]
    const isTreeCurrent = (): boolean => false
    this.changes = side.make({ w, at, lock, locked, index, file, places: 0, isTreeCurrent }).changes
  }
  private bytesOf(page: number): Uint8Array {
    const { store: w, at } = this.h.world
    return new Uint8Array(w.buffer, w.byteOffset + at.page * 4 + page * PAGE, PAGE)
  }
  private wordOf(page: number, field: PageField): number {
    const { store: w, at } = this.h.world
    return w[at.pageTable + page * PageField.WORDS + field]!
  }
  /** Where the changed pages are that a file has. */
  private changed(): string[] {
    const { store: w, at } = this.h.world
    return Array.from({ length: at.pages }, (_, page) => page)
      .filter((page) => this.wordOf(page, PageField.STATE) === PageState.DIRTY)
      .map((page) => ({
        file: fileAt(w, at, this.wordOf(page, PageField.INODE)),
        index: this.wordOf(page, PageField.INDEX),
      }))
      .map(placeIn)
      .toSorted()
  }
  take(): void {
    this.finish()
    const { f, h } = this
    const changed = this.changed()
    const { copies } = this.changes.take()
    this.frozen = copies.map((copy) => ({ ...copy, bytes: this.bytesOf(copy.page).slice() }))
    const places = copies.map(placeIn)
    f.equal("places in files that are saved", new Set(places).size, copies.length)
    f.equal("pages that are saved", places.toSorted().join(), changed.join())
    const isLost = ({ page }: Copy): boolean => this.wordOf(page, PageField.INODE) === 0
    f.equal("pages of no file that are saved", copies.filter(isLost).length, 0)
    const isFrozen = ({ page }: Copy): boolean =>
      this.wordOf(page, PageField.STATE) === PageState.FROZEN
    f.isTrue("all of them are frozen", copies.every(isFrozen))
    for (const list of [Head.DIRTY_INODES, Head.DIRTY_DENTRIES, Head.DIRTY_PAGES])
      f.equal(`list ${Head[list]} after a save`, h.head(list), END)
  }
  finish(): void {
    const { f, h, frozen } = this
    const { store: w } = h.world
    this.frozen = []
    for (const copy of frozen) {
      const bytes = this.bytesOf(copy.page).slice()
      const isFrozen = (this.wordOf(copy.page, PageField.STATE) & PageState.FROZEN) !== 0
      f.isTrue(`${placeIn(copy)} is frozen until it is copied`, isFrozen)
      f.isTrue(`${placeIn(copy)} is copied as it was`, isSame(bytes, copy.bytes))
      this.saved.set(placeIn(copy), bytes)
    }
    this.settle(frozen)
    w[Head.COMMITTING] = 0
    w[Head.COMMITS]!++
    w[Head.SYNC_DONE] = w[Head.SYNC_WANT]!
    answerAll(h)
  }
  /** Each page has its block then, or is free when its file has let go of it meanwhile. */
  private settle(copies: readonly Copy[]): void {
    const { f, h } = this
    const isDropped = ({ page }: Copy): boolean =>
      (this.wordOf(page, PageField.STATE) & PageState.DROPPED) !== 0
    const blocks = Int32Array.from(copies, (_, index) => index + 1)
    const wanted = copies.map((copy, i) => (isDropped(copy) ? 0 : blocks[i]!))
    const [left, dropped] = [h.head(Head.PAGES_LEFT), wanted.filter((block) => block === 0).length]
    this.changes.thaw(copies, blocks)
    const placed = copies.map(({ page }) => this.wordOf(page, PageField.PLACE))
    f.equal("the blocks of the pages", placed.join(), wanted.join())
    const isBusy = ({ page }: Copy): boolean => this.wordOf(page, PageField.STATE) !== 0
    f.equal("pages that are still frozen", copies.filter(isBusy).length, 0)
    f.equal("pages that come back", h.head(Head.PAGES_LEFT) - left, dropped)
  }
  /** Once everything is saved, the disk has the pages of the file as they are in memory. */
  check(path: string): void {
    this.take()
    this.finish()
    const { f, h } = this
    const { store: w, at } = h.world
    const { size } = h.look(path)
    const row = h.world.rowOf(path)
    const pages = Array.from({ length: at.pages }, (_, page) => page).filter(
      (page) =>
        this.wordOf(page, PageField.PLACE) !== 0 &&
        this.wordOf(page, PageField.STATE) === 0 &&
        this.wordOf(page, PageField.INODE) === row &&
        this.wordOf(page, PageField.INDEX) >= 0,
    )
    f.isTrue("the file has pages", pages.length > 0 || size === 0)
    for (const page of pages) {
      const index = this.wordOf(page, PageField.INDEX)
      const saved = this.saved.get(placeIn({ file: fileAt(w, at, row), index }))
      const isRight = saved !== undefined && isSame(saved, this.bytesOf(page))
      f.isTrue(`page ${index} is on the disk as it is in memory`, isRight)
    }
  }
}

const LENGTHS = [8193, 12_288, 16_384, 20_000, 20_480, 40_001, 61_440] as const
const SHORT = [1, 100, 4095, 4096, 5000, 8192] as const
const PLACES = [0, 1, 1000, 4095, 4096, 4097, 20_000, 28_672, 50_000, 99_999] as const
function writeFrom(dice: Dice, lengths: readonly number[]): Write {
  const byte = 1 + dice.below(250)
  const bytes = Uint8Array.from({ length: dice.of(lengths) }, (_, index) => byte + (index >> 9))
  return {
    way: dice.of([Way.POSITION, Way.END, Way.PLACE]),
    place: dice.of(PLACES),
    bytes,
    pieces: 1 + dice.below(3),
  }
}
/** Something that the other program does, or the disk Worker. */
function act(dice: Dice, team: Team, disk: Disk | undefined): void {
  const acts = [
    () => team.byTwo(writeFrom(dice, SHORT)),
    () => team.byTwo(writeFrom(dice, LENGTHS)),
    () => team.seek(dice.of(PLACES)),
    () => team.resize(dice.of(PLACES)),
    () => disk?.take(),
    () => disk?.finish(),
  ]
  dice.of(acts)()
}
/** Where the file is. A volume of its own counts its pages. */
const Home = { MEMORY: "in memory", DISK: "for a disk", VOLUME: "in a volume" } as const
type Home = (typeof Home)[keyof typeof Home]
/** Many long writes, each with something else in its middle. Answers how many of them there were. */
function mix(f: Findings, home: Home, seed: number): number {
  const STEPS = 60
  const h = new Hand(home === Home.DISK)
  if (home === Home.VOLUME) mountHere(h)
  const team = new Team(f, h)
  const disk = home === Home.DISK ? new Disk(f, h) : undefined
  // More than half of the few pages would be unsaved soon, and then a write waits for the disk.
  const room = (): void => {
    if (team.model.bytes.length > MOST_SIZE) team.resize(5000)
    disk?.take()
    disk?.finish()
  }
  const dice = new Dice(seed)
  let came = 0
  for (let step = 0; step < STEPS && f.wrong.length === 0; step++) {
    // What the file loses here is still on the list for the disk, and the write gets those pages first.
    if (dice.below(2) === 0) {
      team.byOne(writeFrom(dice, LENGTHS))
      team.resize(dice.of(SHORT))
    }
    const write = writeFrom(dice, LENGTHS)
    const others = dice.below(3)
    const isInTheMiddle = inTheMiddleOf(
      () => team.write(team.one, write),
      () => {
        for (let other = 0; other < others; other++) act(dice, team, disk)
      },
    )
    if (isInTheMiddle) came++
    team.expect(write)
    team.compare(`seed ${seed}, step ${step}`)
    room()
  }
  disk?.check(PATH)
  return came / STEPS
}
function mountHere(h: Hand, pages = h.world.at.pages / 4, hasOwnRoom = false): void {
  h.world.root.make({ kind: Making.MOUNT, path: "/open", mode: 0o755, pages, hasOwnRoom })
}
class Lost extends Error {}
/** A Worker that ends before one of its stores leaves everything as it is. */
function isLost(work: () => void): boolean {
  try {
    work()
    return false
  } catch (error) {
    if (error instanceof Lost) return true
    throw error
  }
}
const heldBy = ({ world }: Hand, worker: number): number => world.store[Head.HELD + worker]!
/** So many bytes were in a file that is gone. Their pages are free, or still on the list for the disk. */
function soil({ h, one }: Pick<Team, "h" | "one">, bytes = 2 * STEP): void {
  const fd = h.open("/open/gone", { flags: Open.CREAT, write: true })
  one.fill(GONE, bytes)
  one.list([BUFFER, bytes])
  one.write(fd)
  h.world.five.close(fd)
  h.world.by.unlink(h.task, AT_CWD, "/open/gone")
}

/**
 * A write that waits for the disk once `steps` of it are in the file. A signal comes then, whose handler puts `what` at the descriptor.
 * It runs when all of the write is in the file.
 */
function replaceAfter(f: Findings, way: Way, what: "a pipe" | "nothing", steps: number): void {
  const where = `${way}, ${what} after ${steps} steps`
  const h = new Hand(true)
  const { by, kernel, signals, store: w, wakes } = h.world
  const writer = new Program(h)
  const fd = h.open(PATH, { flags: Open.CREAT, write: true, appends: way === Way.END })
  const twin = by.dup(h.task, fd, 0, false, false)
  const [reader, pipe] = by.pipe(h.task)
  by.setFlags(h.task, reader, FdFlag.NONBLOCK)
  writer.fill(NEW, PARTS_LENGTH)
  writer.list([BUFFER, PARTS_LENGTH])
  by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
  let handled = 0
  writer.place.seat.dispatch = () => {
    if (signals.claimSignal(h.task.slot) !== Signal.INT) return 0
    handled++
    f.equal(`${where}: the size when the handler runs`, h.look(PATH).size, PARTS_LENGTH)
    if (what === "nothing") by.close(h.task, fd)
    else f.equal(`${where}: the dup`, by.dup(h.task, pipe, fd, true, false), fd)
    return RAN_AND_RESTARTS
  }
  // The signal wakes the call when the disk has nothing for it yet. So it waits once more.
  const waits = onWaits(
    writer,
    () => void new HostSignals(kernel).kill(h.task.pid, Signal.INT),
    () => {
      w[Head.FULL] = 0
      w[Head.SYNC_DONE] = w[Head.SYNC_WANT]!
      wakes.diskAnswered()
    },
  )
  let errno: number | undefined
  const write = (): void => {
    errno = way === Way.PLACE ? writer.writeAt(fd, 0) : writer.write(fd)
  }
  const fillDisk = (): void => {
    w[Head.FULL] = Errno.NOSPC
    w[Head.FULL_AT] = w[Head.CHANGES]! - 1
  }
  inTheMiddleOf(write, fillDisk, steps + 1)
  f.equal(`${where}: handlers and waits`, [handled, waits()].join(), "1,2")
  f.equal(`${where}: the write`, errno, 0)
  f.equal(`${where}: its count`, writer.moved, PARTS_LENGTH)
  f.equal(`${where}: the size`, h.look(PATH).size, PARTS_LENGTH)
  const position = by.seek(h.task, twin, 0, Whence.CUR)
  f.equal(`${where}: the position`, position, way === Way.PLACE ? 0 : PARTS_LENGTH)
  const inPipe = by.read(h.task, reader, new Uint8Array(1))
  f.equal(`${where}: a read of the pipe`, inPipe, -Errno.AGAIN)
  f.equal(`${where}: pages still held`, heldBy(h, WORKER), 0)
  f.isWhole(h)
  isInRust(f, h, way === Way.PLACE ? "fd_pwrite" : "fd_write")
}

const cases: Cases = {
  "what others do in the middle of a long write comes before all of it"(f) {
    const SEEDS = 12
    for (const home of Object.values(Home)) {
      let share = 0
      for (let seed = 1; seed <= SEEDS && f.wrong.length === 0; seed++)
        share += mix(f, home, seed) / SEEDS
      const what = `${home}: most of them have a middle, and not only ${share.toFixed(2)}`
      f.isTrue(what, share > 0.9 || f.wrong.length > 0)
    }
  },
  "a volume that is almost full gets the part that fits"(f) {
    const BEFORE = 5000
    // Behind its first pages a file needs one more, which says where the others are.
    for (const [room, pages] of [
      [DIRECT - 3, DIRECT - 3],
      [DIRECT, DIRECT],
      [DIRECT + 1, DIRECT],
      [DIRECT + 2, DIRECT + 1],
      [DIRECT + 5, DIRECT + 4],
    ] as const) {
      const h = new Hand(false)
      mountHere(h, room)
      const team = new Team(f, h)
      const { model, one, position } = team
      team.byOne(long(Way.POSITION, BEFORE, 0, OLD))
      const bytes = bytesOf(NEW, 80_000)
      const fits = pages * PAGE - BEFORE
      for (const [errno, count] of [
        [0, fits],
        [Errno.NOSPC, undefined],
      ] as const) {
        one.bytes.set(bytes, BUFFER)
        one.list([BUFFER, bytes.length])
        f.equal(`room for ${room} pages: the answer`, one.write(position), errno)
        if (count !== undefined) f.equal(`room for ${room} pages: the count`, one.moved, count)
      }
      model.put(BEFORE, bytes.subarray(0, fits))
      model.position = pages * PAGE
      team.compare(`room for ${room} pages`)
    }
  },
  // All files have a limit together there, and what isn't saved yet counts with what is.
  "on a page without storage a file gets the part that fits, once everything is saved"(f) {
    const LENGTH = 5
    interface Try {
      readonly room: number
      /** So many pages of the file are there and saved. */
      readonly before?: number
      /** Something else is not saved yet, and so many pages come free when it is. */
      readonly leaves?: number
      /** How long the file is each time it waits. */
      readonly waits: readonly number[]
      readonly fits: number
      /** The file is in a volume that is only in memory, and may have so many pages itself. */
      readonly own?: number
      /** They count only there, whatever all others have. */
      readonly isAlone?: boolean
    }
    const tries: Readonly<Record<string, Try>> = {
      "everything is saved": { room: 3, waits: [3], fits: 3 },
      "something isn't saved, and makes room": { room: 3, leaves: 2, waits: [0], fits: 5 },
      "something isn't saved, and makes none": { room: 3, leaves: 0, waits: [0, 3], fits: 3 },
      "over pages that are saved": { room: 3, before: 2, waits: [3], fits: 5 },
      "in a volume in memory": { room: 3, own: 9, waits: [], fits: 3 },
      "beside something that isn't saved": { room: 3, own: 9, leaves: 2, waits: [0], fits: 5 },
      "in a volume that is full itself": { room: 3, own: 3, leaves: 2, waits: [], fits: 3 },
      "in a volume with its own room": { room: 0, own: 9, isAlone: true, waits: [], fits: 5 },
      "in one that is full": { room: 9, own: 3, isAlone: true, leaves: 2, waits: [], fits: 3 },
      "in one that is full beside others": {
        room: 3,
        own: 3,
        isAlone: true,
        leaves: 2,
        waits: [],
        fits: 3,
      },
    }
    for (const [what, wanted] of Object.entries(tries)) {
      const { room, before = 0, leaves, waits, fits, own, isAlone } = wanted
      const h = new Hand(true)
      const disk = new Disk(f, h)
      const elsewhere = h.open("/tmp-file", { flags: Open.CREAT, write: true })
      f.isTrue(`${what}: another file: ${elsewhere}`, elsewhere >= 0)
      if (own !== undefined) mountHere(h, own, isAlone)
      const team = new Team(f, h)
      const { one, position, model } = team
      if (before > 0) team.byOne(long(Way.POSITION, before * PAGE, 0, OLD))
      team.seek(0)
      disk.take()
      disk.finish()
      if (leaves !== undefined) f.equal("a change elsewhere", one.resize(elsewhere, 1), 0)
      const { store: w } = h.world
      keepInMemory(h.world, room)
      const inMemory = mountRow(FIRST_VOLUME) + MountField.PAGES
      const counted = w[inMemory]!
      const sizes: number[] = []
      one.onPark = () => {
        // By somebody who doesn't wait.
        const found = h.other.by.stat(h.other.tasks[1]!, AT_CWD, PATH, true)
        sizes.push(typeof found === "number" ? found : found.size / PAGE)
        disk.take()
        disk.finish()
        // A save also finds out what others have left, and what was replaced.
        if (sizes.length === 1) w[Head.DISK_FREE]! += before + (leaves ?? 0)
      }
      one.fill(NEW, LENGTH * PAGE)
      one.list([BUFFER, LENGTH * PAGE])
      f.equal(`${what}: the answer`, one.write(position), 0)
      f.equal(`${what}: pages that were written`, (one.moved ?? 0) / PAGE, fits)
      f.equal(`${what}: how long the file was at each wait`, String(sizes), String(waits))
      if (isAlone) f.equal(`${what}: pages that count for all`, w[inMemory], counted)
      model.put(0, bytesOf(NEW, fits * PAGE))
      model.position = fits * PAGE
      team.compare(what)
    }
  },
  "a file in a volume in memory gets no page that the disk still looks at"(f) {
    const h = new Hand(true)
    soil({ h, one: new Program(h, MEMORY) })
    const { store: w, at } = h.world
    f.isTrue("pages of the file that is gone are on the list", w[Head.PAGE_AGAIN] !== 0)
    mountHere(h)
    const team = new Team(f, h)
    team.byOne(long(Way.POSITION, STEP))
    // Not the number that programs see: each volume counts for itself.
    const file = h.world.rowOf(PATH)
    const rowOf = (page: number): number => at.pageTable + page * PageField.WORDS
    const isIts = (page: number): boolean => w[rowOf(page) + PageField.INODE] === file
    const its = Array.from({ length: at.pages }, (_, page) => page).filter(isIts)
    f.isTrue("the file has pages", its.length >= STEP / PAGE)
    let onList = 0
    for (let page = w[Head.DIRTY_PAGES]!; page !== END; page = w[rowOf(page) + PageField.NEXT]!)
      if (isIts(page)) onList++
    f.equal("those that the disk would save", onList, 0)
    team.compare("a volume beside a disk")
  },
  // Nobody writes into that page, so the file gets another one for the bytes behind its end.
  "a file that grows while the disk reads its last page leaves no page behind"(f) {
    const [SIZE, FURTHER] = [100, 5000]
    const h = new Hand(true)
    const disk = new Disk(f, h)
    const team = new Team(f, h)
    team.byOne(long(Way.POSITION, SIZE))
    disk.take()
    disk.finish()
    const before = h.head(Head.PAGES_LEFT)
    team.byOne(long(Way.PLACE, SIZE))
    disk.take()
    team.resize(FURTHER)
    disk.finish()
    f.equal("free pages after it has grown", h.head(Head.PAGES_LEFT), before)
    team.byOne(long(Way.PLACE, SIZE, FURTHER - SIZE))
    disk.take()
    team.byOne(long(Way.PLACE, SIZE, 2 * FURTHER))
    disk.finish()
    f.equal("free pages after a write behind its end", h.head(Head.PAGES_LEFT), before - 2)
    team.compare("both")
  },
  // The places of all steps are taken with the first one, but at the end of a file each looks for it.
  "what others do between two steps of a longer write"(f) {
    const [FROM, LENGTH, THEIR_LENGTH] = [100, 2 * STEP + 3000, 500]
    const FIRST = STEP - FROM
    for (const way of [Way.POSITION, Way.PLACE, Way.END])
      for (const what of ["nothing", "a write", "a seek", "a cut"] as const) {
        const team = new Team(f, new Hand(false))
        const { model, one } = team
        team.byOne(long(Way.POSITION, FROM, 0, OLD))
        const write = long(way, LENGTH, FROM)
        const [first, rest] = [write.bytes.subarray(0, FIRST), write.bytes.subarray(FIRST)]
        const other = {
          nothing: () => {},
          "a write": () => team.byTwo(long(Way.END, THEIR_LENGTH, 0, THEIRS)),
          "a seek": () => team.seek(7),
          "a cut": () => team.resize(10),
        }[what]
        const isInTheMiddle = inTheMiddleOf(
          () => team.write(one, write),
          () => {
            model.put(FROM, first)
            if (way === Way.POSITION) model.position = FROM + LENGTH
            other()
            if (way === Way.END) model.put(model.bytes.length, rest)
            else if (what !== "a cut") model.put(STEP, rest)
          },
          2,
        )
        f.isTrue(`${way}, ${what}: it has two steps`, isInTheMiddle)
        // It is behind the last step, as on Linux, wherever that has found the end.
        if (way === Way.END)
          f.equal(
            `${what}: the position with O_APPEND`,
            team.positionOf(team.end),
            model.bytes.length,
          )
        team.compare(`${way}, ${what}`)
      }
  },
  "a pwrite starts its copy again when another process sets O_APPEND"(f) {
    const team = new Team(f, new Hand(false))
    const { h, model, one, two, position } = team
    team.byOne(long(Way.POSITION, 5000, 0, OLD))
    const write = long(Way.PLACE, 50_000, 100)
    let copies = 0
    whileCopying(
      () => team.write(one, write),
      () => {
        if (++copies !== 1) return
        f.equal("changed flags", h.other.by.setFlags(two.by!, position, FdFlag.APPEND), 0)
      },
    )
    f.equal("copies of the same step", copies, 2)
    model.put(model.bytes.length, write.bytes)
    team.compare("appended at the new place")
    f.equal("pages still held", heldBy(h, WORKER), 0)
    isInRust(f, h, "fd_pwrite")
  },
  // The bytes belong into the file that was at the descriptor when the call began.
  "a pwrite stays in its file when another thread sets O_APPEND and puts another file at the descriptor"(
    f,
  ) {
    const [SIZE, PLACE, MOST] = [5000, 100, 10]
    const tries = {
      "only the flag": { sets: true, puts: false, copies: 2 },
      "only the file": { sets: false, puts: true, copies: 1 },
      both: { sets: true, puts: true, copies: 2 },
    } as const
    for (const [what, wanted] of Object.entries(tries)) {
      const team = new Team(f, new Hand(false))
      const { h, model, one, position } = team
      const helper = secondThread(h)
      const { by } = h.other
      team.byOne(long(Way.POSITION, SIZE, 0, OLD))
      const theirs = h.open("/open/theirs", { flags: Open.CREAT, write: true })
      const write = long(Way.PLACE, 50_000, PLACE)
      let copies = 0
      whileCopying(
        () => team.write(one, write),
        () => {
          if (++copies > MOST) throw new Error(`${what}: the same step again and again`)
          if (copies !== 1) return
          if (wanted.sets) f.equal("the flag", by.setFlags(helper, position, FdFlag.APPEND), 0)
          if (wanted.puts)
            f.equal("the dup", by.dup(helper, theirs, position, true, false), position)
        },
      )
      f.equal(`${what}: copies of the same step`, copies, wanted.copies)
      model.put(wanted.sets ? SIZE : PLACE, write.bytes)
      f.isTrue(`${what}: the bytes`, isSame(team.contents(), model.bytes))
      f.equal(`${what}: bytes in the other file`, h.look("/open/theirs").size, 0)
      f.equal(`${what}: pages still held`, heldBy(h, WORKER), 0)
      f.isWhole(h)
      isInRust(f, h, "fd_pwrite")
    }
  },
  "SIGKILL ends a long write between two steps, also when each step has to begin anew"(f) {
    const [SIZE, PLACE, A_TURN] = [5000, 100, 2]
    const tries = {
      "it goes on": { killedAt: 1, isDisturbed: false },
      "it begins anew": { killedAt: 4, isDisturbed: true },
    } as const
    for (const [what, { killedAt, isDisturbed }] of Object.entries(tries)) {
      const team = new Team(f, new Hand(false))
      const { h, model, one, two, position } = team
      const { calls } = h.world
      team.byOne(long(Way.POSITION, SIZE, 0, OLD))
      // Nothing kills the first process.
      const victim = childOf(h, h.task, WORKER)
      one.by = victim
      const appends = (flags: number): void =>
        f.equal("changed flags", h.other.by.setFlags(two.by!, position, flags), 0)
      // As in the Worker of a program. The others take the flag away again before the next step takes its pages.
      calls.tick = (task) => {
        if (calls.gone(task)) return LEFT
        one.budget.value = A_TURN
        if (isDisturbed) appends(0)
        return 0
      }
      one.budget.value = A_TURN
      const write = long(Way.PLACE, 2 * STEP + 3000, PLACE)
      let copies = 0
      let left: unknown
      try {
        whileCopying(
          () => team.write(one, write),
          () => {
            copies++
            if (isDisturbed) appends(FdFlag.APPEND)
            if (copies !== killedAt) return
            h.other.signals.kill(victim.pid, Signal.KILL, two.by!.home)
            if (h.world.kernel.proc(victim.slot, P.Kill) !== Signal.KILL)
              throw new Error("the writer did not receive SIGKILL")
          },
        )
      } catch (error) {
        left = error
      }
      f.isTrue(`${what}: the program is left: ${String(left)}`, left === LEAVE)
      f.equal(`${what}: copies`, copies, killedAt)
      if (!isDisturbed) model.put(PLACE, write.bytes.subarray(0, STEP - PLACE))
      f.equal(`${what}: pages still held`, heldBy(h, WORKER), 0)
      h.world.processes.end(victim.slot, 0)
      one.by = undefined
      f.isTrue(`${what}: what is in the file`, isSame(team.contents(), model.bytes))
      f.isWhole(h)
    }
  },
  "a longer write goes on in Rust when somebody begins to watch files"(f) {
    const LENGTH = 2 * STEP + 3000
    for (const way of [Way.POSITION, Way.PLACE, Way.END]) {
      const team = new Team(f, new Hand(false))
      const { h, one } = team
      team.byOne(long(Way.POSITION, 100, 0, OLD))
      const write = long(way, LENGTH, 50)
      const watch = (): void => hearOf(h, Change.WRITTEN)
      const isInTheMiddle = inTheMiddleOf(() => team.write(one, write), watch, 2)
      f.isTrue(`${way}: its first step is in Rust`, isInTheMiddle)
      hearOf(h, 0)
      team.expect(write)
      team.compare(way)
      isInRust(f, h, "fd_write", "fd_pwrite")
    }
  },
  "others have their turn between two steps of a longer write"(f) {
    const [LENGTH, STEPS, A_TURN] = [2 * STEP + 3000, 3, 256]
    for (const way of [Way.POSITION, Way.PLACE, Way.END]) {
      const team = new Team(f, new Hand(false))
      const { h, one, look } = team
      team.byOne(long(Way.POSITION, 100, 0, OLD))
      const other = new Program(h, MEMORY)
      other.by = childOf(h, h.task, WORKER)
      other.list([BUFFER, STEP])
      let looks = 0
      h.world.calls.tick = () => {
        looks++
        for (const program of [one, other]) program.budget.value = A_TURN
        // Its Worker writes down where this goes on in the same words as for the write.
        f.equal(`${way}: a long read of another program`, other.read(look), 0)
        return 0
      }
      one.budget.value = 2
      const write = long(way, LENGTH, 50)
      const hasAllSteps = inTheMiddleOf(
        () => team.write(one, write),
        () => {},
        STEPS,
      )
      f.isTrue(`${way}: all its steps are in Rust`, hasAllSteps)
      f.equal(`${way}: looks at the clock`, looks, 1)
      f.isTrue(`${way}: the other one has read`, (other.moved ?? 0) > 0)
      team.expect(write)
      team.compare(way)
    }
  },
  "another thread closes the file in the middle, and it gets all bytes"(f) {
    const team = new Team(f, new Hand(false))
    const { h, one, position } = team
    h.task.threaded = true
    thread(h, h.task, true)
    team.byOne(long(Way.POSITION, 100, 0, OLD))
    const write = long(Way.POSITION, STEP + 5000)
    const isInTheMiddle = inTheMiddleOf(
      () => team.write(one, write),
      () => void h.world.processes.close(h.task.slot, position),
    )
    f.isTrue("it has a middle", isInTheMiddle)
    f.isTrue("the descriptor is closed", h.world.kernel.file(h.task.slot, position) < 0)
    team.model.put(100, write.bytes)
    const got = team.contents()
    f.isTrue("the bytes", isSame(got, team.model.bytes))
    f.isWhole(h)
  },
  "a long write stops when another thread empties the list and replaces the descriptor"(f) {
    for (const positioned of [false, true]) {
      const h = new Hand(false)
      const { kernel } = h.world
      const { core } = kernel
      if (!(core instanceof TimedCore)) throw new Error("missing the clock")
      const helper = secondThread(h)
      const writer = new Program(h, 1, threadsMemory())
      const [reader, pipe] = [0, 1]
      f.equal("pipe", writer.pipe(), 0)
      // One byte keeps the pipe on the staged path and makes its contents easy to check.
      writer.list([BUFFER, 1])
      f.equal("prime the pipe", writer.write(pipe), 0)
      f.equal("bytes in the pipe", writer.moved, 1)
      const fd = h.open(PATH, { flags: Open.CREAT, write: true })
      const each = 6000
      const restoreList = (): void => writer.list([BUFFER, each], [BUFFER + each, each])
      writer.fill(NEW, 2 * each)
      restoreList()
      // The bridge has counted the bytes when it first needs the lock. It asks for
      // the time after copying, while the original file and its pages are still held.
      const { mutex } = h.other.kernel
      const { awaitLock } = kernel
      mutex.take()
      kernel.awaitLock = () => {
        kernel.awaitLock = awaitLock
        mutex.drop()
        writer.list([BUFFER, 0], [BUFFER, 0])
      }
      core.beforeTime = () => {
        core.beforeTime = undefined
        f.isTrue("pages borrowed", heldBy(h, WORKER) > 0)
        f.isTrue("file held", kernel.proc(h.task.slot, P.Uses) !== 0)
        f.equal("replace the descriptor", h.other.by.dup(helper, pipe, fd, true, false), fd)
        restoreList()
      }
      const errno = positioned ? writer.writeAt(fd, 0) : writer.write(fd)
      f.isTrue("the list changed after validation", kernel.awaitLock === awaitLock)
      f.isTrue("the descriptor changed during the write", core.beforeTime === undefined)
      f.equal("the write", errno, Errno.FAULT)
      f.equal("no count on failure", writer.moved, undefined)
      f.equal("pages returned", heldBy(h, WORKER), 0)
      f.equal("file released", kernel.proc(h.task.slot, P.Uses), 0)
      f.equal("file size", h.look(PATH).size, 0)
      writer.list([BUFFER, 2 * each + 1])
      f.equal("read the pipe", writer.read(reader), 0)
      f.equal("only the original byte", writer.moved, 1)
      isInRust(f, h, positioned ? "fd_pwrite" : "fd_write")
      f.isWhole(h)
    }
  },
  "a handler replaces the descriptor of a write that waits with a part in the file, and all of it goes there first"(
    f,
  ) {
    for (const way of [Way.POSITION, Way.END, Way.PLACE])
      for (const what of ["a pipe", "nothing"] as const)
        for (const steps of [1, 2]) replaceAfter(f, way, what, steps)
  },
  "another thread makes the list shorter in the middle, and nothing of old pages comes into the file"(
    f,
  ) {
    for (const isDurable of [false, true]) {
      const team = new Team(f, new Hand(isDurable))
      const { h, one, model, position } = team
      soil(team)
      team.byOne(long(Way.POSITION, 300, 0, OLD))
      const [EACH, LEFT] = [10_000, 700]
      one.bytes.fill(NEW, BUFFER, BUFFER + 2 * EACH)
      one.list([BUFFER, EACH], [BUFFER + EACH, EACH])
      const isInTheMiddle = inTheMiddleOf(
        () => void f.equal("the write", one.write(position), 0),
        () => void one.view.setUint32(12, LEFT, true),
      )
      f.isTrue("it has a middle", isInTheMiddle)
      f.equal("its count", one.moved, EACH + LEFT)
      model.put(300, bytesOf(NEW, EACH + LEFT))
      model.position = model.bytes.length
      team.compare("afterwards")
      f.equal("pages that the Worker still has", heldBy(h, WORKER), 0)
      // What lies behind the end of a file comes to light when it grows.
      team.resize(60_000)
      team.compare("when it has grown")
    }
  },
  "what a page keeps comes from the disk first, and nobody has pages meanwhile"(f) {
    const team = new Team(f, new Hand(true))
    const { h, one } = team
    const disk = new Disk(f, h)
    team.byOne(long(Way.POSITION, 40_000, 0, OLD))
    disk.take()
    disk.finish()
    // The first and the last one that the write comes to.
    const pages = [0, 5].map((index) => new ColdFile(h, PATH, index))
    let waits = 0
    one.onPark = () => {
      f.equal("pages of the Worker while it waits", heldBy(h, WORKER), 0)
      pages[waits++]?.answer()
    }
    team.byOne(long(Way.PLACE, 20_000, 1000))
    f.equal("waits", waits, pages.length)
    team.compare("afterwards")
    disk.check(PATH)
  },
  "a write stays one change when its first and last pages push each other out"(f) {
    for (const length of [PAGE, 20_000]) {
      const team = new Team(f, new Hand(true))
      const { h, one } = team
      const disk = new Disk(f, h)
      team.byOne(long(Way.POSITION, 40_000, 0, OLD))
      disk.take()
      disk.finish()
      const from = 1000
      const first = new ColdFile(h, PATH)
      const last = new ColdFile(h, PATH, Math.floor((from + length - 1) / PAGE))
      const before = h.head(Head.CHANGES)
      const waits = onWaits(
        one,
        () => first.answer(),
        () => {
          first.leave()
          last.answer()
        },
        () => {
          last.leave()
          first.answer()
        },
        () => {
          f.isTrue(`${length} bytes: the first page is unchanged`, first.isBack)
          last.answer()
        },
      )
      team.byOne(long(Way.PLACE, length, from))
      f.equal("waits", waits(), 4)
      f.equal(`${length} bytes: changes`, h.head(Head.CHANGES) - before, 1)
      team.compare("afterwards")
      disk.check(PATH)
    }
  },
  "an exception in the middle leaves the file as it was, and the pages go to the next write or back"(
    f,
  ) {
    const team = new Team(f, new Hand(true))
    const { h, one } = team
    team.byOne(long(Way.POSITION, 30_000, 0, OLD))
    const cut = (): void => {
      const isCut = isLost(() =>
        inTheMiddleOf(
          () => team.write(one, long(Way.PLACE, 20_000, 1000)),
          () => {
            throw new Lost("the stack is full")
          },
        ),
      )
      f.isTrue("the exception comes out", isCut)
      f.isTrue("the Worker has pages", heldBy(h, WORKER) !== 0)
      team.compare("after an exception")
    }
    cut()
    team.byOne(long(Way.PLACE, 50_000, 2000))
    f.equal("pages after the next write", heldBy(h, WORKER), 0)
    team.compare("after the next write")
    cut()
    h.world.processes.end(h.task.slot, 0)
    f.equal("pages after the end of the program", heldBy(h, WORKER), 0)
    f.isWhole(h)
  },
  "a Worker that is lost at any step has put in all of its bytes, or none"(f) {
    for (const way of [Way.POSITION, Way.END, Way.PLACE]) {
      const team = new Team(f, new Hand(true))
      soil(team)
      team.byOne(long(Way.POSITION, 30_000, 0, OLD))
      team.seek(1000)
      loseAt(f, team, long(way, 20_000, 1000), (steps) =>
        Array.from({ length: steps }, (_, at) => at),
      )
    }
  },
  // The pages that it had taken go back, and were never among those that the volume counts.
  "a Worker that is lost at any step leaves the pages of a volume in memory counted rightly"(f) {
    const h = new Hand(false)
    mountHere(h)
    const team = new Team(f, h)
    team.byOne(long(Way.POSITION, 30_000, 0, OLD))
    loseAt(f, team, long(Way.PLACE, 20_000, 50_000), (steps) =>
      Array.from({ length: steps }, (_, at) => at),
    )
  },
  // The file ends within a page that the disk Worker is at. So the write takes a page from the list of those to take again, clears the
  // rest of it, and puts it back there when its own pages take the place. An undo needs to know what followed it.
  "a Worker that is lost at any step leaves each page once among those to take again"(f) {
    const team = new Team(f, new Hand(true))
    const disk = new Disk(f, team.h)
    team.byOne(long(Way.POSITION, 5000, 0, OLD))
    disk.take()
    soil(team)
    team.seek(5100)
    loseAt(f, team, long(Way.POSITION, 20_000), (steps) =>
      Array.from({ length: steps }, (_, at) => at),
    )
  },
  // Up to here, the list of what an undo puts back has to have room for all of it.
  "the longest step can be taken back everywhere, with all of its pages"(f) {
    const PAGES = 16_384
    const LONGEST = LONG_WRITE_PAGES * PAGE
    const TRIES = 40
    // Only the last steps come after the change itself.
    const every = (steps: number): number[] =>
      Array.from({ length: TRIES }, (_, at) => Math.floor(((at + 0.5) * steps) / TRIES)).concat(
        steps - 1,
      )
    // Over pages that nobody has saved, and into a file that has holes there and whose map is new too.
    for (const [before, place] of [
      [LONGEST, 0],
      [0, 500 * PAGE],
    ] as const) {
      const h = new Hand(false).with(makeWorld(true, PAGES))
      const team = new Team(f, h, Math.ceil((2 * LONGEST + place) / 65536) + 1)
      soil(team, LONGEST)
      if (before > 0) team.byOne(long(Way.PLACE, before, 0, OLD))
      team.resize(before || place)
      const most = loseAt(f, team, long(Way.PLACE, LONGEST, place), every)
      f.isTrue(`it writes down much, and not only ${most} words`, most > 2 * LONG_WRITE_PAGES)
    }
  },
  // Whoever wants the lock would wait for as long as it takes to copy all of the bytes once more.
  "many bytes move without the lock when others were at their place, and with it when that happens again"(
    f,
  ) {
    const PAGES = 300
    const LENGTH = PAGES * PAGE + 1234
    for (const way of [Way.POSITION, Way.END, Way.ALONE]) {
      const theirs = way === Way.ALONE ? Way.END : way
      const [alone, once, twice] = [0, 1, 2].map((others) => {
        const h = new Hand(false).with(makeWorld(true, 16_384))
        const team = new Team(f, h, Math.ceil((2 * LENGTH) / 65536) + 1)
        const { world } = h
        const { kernel, at, tasks, files } = world
        let steps = 0
        const count = (): void => void (steps += Number(files.lock.holder === WORKER + 1))
        const mover = newWorker(kernel.memory, at, WORKER, tasks, count)
        const program = new Program(h.with(mover), team.memory)
        h.with(world)
        const write = long(way, LENGTH)
        const come = (): void => team.byTwo(long(theirs, 100 + others, 0, THEIRS))
        const isInTheMiddle = inTheMiddleOf(
          () => team.write(program, write),
          () => {
            if (others > 0) come()
            // One change sees that the bytes are at a wrong place, and the next one comes when they have moved.
            if (others > 1) mover.meanwhile = () => void (mover.meanwhile = come)
          },
        )
        const what = `${way}, others came ${others} times`
        f.isTrue(`${what}: all of them`, isInTheMiddle && mover.meanwhile === undefined)
        const { core } = mover.kernel
        const missed = core instanceof CheckedCore ? core.tally.calls.fd_write!.missed : -1
        f.equal(`${what}: went on in TypeScript`, missed, 0)
        team.expect(write)
        team.compare(what)
        return steps
      }) as [number, number, number]
      const what = `${way}: steps with the lock: ${alone}, ${once} and ${twice}`
      f.isTrue(what, once < alone + PAGES / 2 && twice > alone + PAGES)
    }
  },
  "two Workers that take pages at the same moment leave as many as one"(f) {
    const team = new Team(f, new Hand(true), 2 * MEMORY)
    const { h, two } = team
    const { world } = h
    const { kernel, at, tasks } = world
    const disk = new Disk(f, h)
    const left = (): number => h.head(Head.PAGES_LEFT)
    // What a program leaves to others here, which has taken much since the disk had everything.
    const LEFT = 39
    const PAGES = STEP / PAGE
    const filler = h.open("/open/filler", { flags: Open.CREAT, write: true })
    team.one.list([BUFFER, PAGE])
    while (left() > LEFT + PAGES + PAGES / 2) team.one.write(filler)
    f.isTrue(`there is room for one of them: ${left()}`, left() >= LEFT + PAGES)
    const others = newWorker(kernel.memory, at, OTHER, tasks)
    const [mine, theirs] = [long(Way.PLACE, STEP), long(Way.PLACE, STEP, 300_000, THEIRS)]
    team.expect(mine)
    team.expect(theirs)
    const live = tablesOf(world)
    const before = copyOf(live)
    /** The other one comes at the free moment with this number. Whether there was one, and how many pages there were at least. */
    const run = (moment: number): readonly [came: boolean, least: number] => {
      restore(live, before)
      let [least, free] = [Infinity, 0]
      let [isReady, came] = [false, false]
      const mover = newWorker(kernel.memory, at, WORKER, tasks, () => {
        if (!isReady || came || h.head(Head.LOCK) !== 0 || free++ !== moment) return
        came = true
        team.write(two, theirs)
      })
      const program = new Program(h.with(mover), team.memory)
      h.with(world)
      let isFull = true
      two.onPark = program.onPark = () => {
        if (!isFull) throw new Error("it waits although there is room")
        isFull = false
        others.root.put("/open/filler", new Uint8Array(0))
        disk.take()
        disk.finish()
      }
      isReady = true
      whileCopying(
        () => team.write(program, mine),
        () => void (least = Math.min(least, left())),
      )
      isReady = false
      return [came, least]
    }
    let moment = 0
    for (let isOver = false; !isOver && f.wrong.length === 0; moment++) {
      const [came, least] = run(moment)
      isOver = !came
      f.isTrue(`moment ${moment}: ${least} pages were left`, least >= LEFT)
      if (came) team.compare(`moment ${moment}`)
    }
    f.isTrue(`the other one came at ${moment} moments`, moment > 2)
  },
  "whoever reads the file during a write gets all of it or nothing"(f) {
    const LENGTH = STEP - PAGE
    const team = new Team(f, new Hand(false))
    const { h, two, model } = team
    const { world } = h
    const { kernel, at, tasks, files } = world
    team.byOne(long(Way.PLACE, STEP, 0, OLD))
    const write = long(Way.PLACE, LENGTH, 300)
    const old = model.bytes
    team.expect(write)
    const version = at.inode + world.rowOf(PATH) * InodeField.WORDS + InodeField.SEQ
    const seen = { old: 0, new: 0, torn: 0 }
    const look = (): void => {
      two.list([BUFFER, STEP])
      f.equal("a read during the write", two.readAt(team.look, 0), 0)
      const got = two.bytes.slice(BUFFER, BUFFER + STEP)
      if (isSame(got, old)) seen.old++
      else if (isSame(got, model.bytes)) seen.new++
      else seen.torn++
    }
    let isReady = false
    // While the file is changing, a reader waits.
    const mover = newWorker(kernel.memory, at, WORKER, tasks, () => {
      if (isReady && (files.w[version]! & 1) === 0) look()
    })
    const program = new Program(h.with(mover), team.memory)
    h.with(world)
    isReady = true
    team.write(program, write)
    isReady = false
    f.equal("reads that saw a part of it", seen.torn, 0)
    f.isTrue(`reads before and after it: ${seen.old}, ${seen.new}`, seen.old > 0 && seen.new > 0)
    team.compare("afterwards")
  },
}
/** Only the build for tests can be stopped at each store, or let others come before it takes the lock. */
const NEEDS_CHECKS: ReadonlySet<string> = new Set([
  "a Worker that is lost at any step has put in all of its bytes, or none",
  "a Worker that is lost at any step leaves the pages of a volume in memory counted rightly",
  "a Worker that is lost at any step leaves each page once among those to take again",
  "the longest step can be taken back everywhere, with all of its pages",
  "two Workers that take pages at the same moment leave as many as one",
  "whoever reads the file during a write gets all of it or nothing",
  "many bytes move without the lock when others were at their place, and with it when that happens again",
])
/** As the page does it once a Worker is gone and nobody has the lock because of it. Its programs end, and its pages go back. */
function bury({ kernel: { core } }: World, gone: number): void {
  if (!(core instanceof TimedCore)) throw new Error("no Rust core to bury a Worker")
  core.bury(gone)
  while (core.reapStep());
}
/**
 * Ends the Worker of a write at some of its steps. Somebody else takes the lock over, and whoever buries it frees its pages. Then
 * all of the write is in the file or nothing. Answers how many words were written down at most.
 */
function loseAt(
  f: Findings,
  team: Team,
  write: Write,
  chosen: (steps: number) => readonly number[],
): number {
  const { h, model } = team
  const { world } = h
  const { kernel, at, tasks } = world
  const judge = newWorker(kernel.memory, at, OTHER, tasks)
  const live = tablesOf(world)
  const before = copyOf(live)
  const [old, position] = [model.bytes, model.position]
  team.expect(write)
  const [done, moved] = [model.bytes, model.position]
  const pagesLeft = (): number => h.head(Head.PAGES_LEFT)
  let most = 0
  /** Answers how many steps it came to, or -1 when it was lost. */
  const run = (last: number): number => {
    restore(live, before)
    let steps = 0
    let isReady = false
    const step = (): void => {
      if (!isReady) return
      most = Math.max(most, Math.abs(h.head(Head.UNDO)))
      if (steps++ === last) throw new Lost()
    }
    h.with(newWorker(kernel.memory, at, WORKER, tasks, step))
    const program = new Program(h, team.memory)
    isReady = true
    const wasLost = isLost(() => team.write(program, write))
    isReady = false
    h.with(world)
    return wasLost ? -1 : steps
  }
  restore(live, before)
  const leftBefore = pagesLeft()
  const steps = run(Infinity)
  const leftAfter = pagesLeft()
  const count = { old: 0, done: 0, held: 0 }
  for (const last of chosen(steps)) {
    if (f.wrong.length > 0) return most
    const what = `${write.way}, stopped at step ${last} of ${steps}`
    f.equal(`${what}: it is lost`, run(last), -1)
    if (judge.files.lock.holder === WORKER + 1) repair.with(judge, WORKER)
    // Whoever calls next would wait for ever.
    if (judge.files.lock.holder !== 0) throw new Error(`${what}: the lock did not come back`)
    if (heldBy(h, WORKER) !== 0) count.held++
    bury(judge, WORKER)
    f.equal(`${what}: pages that it still has`, heldBy(h, WORKER), 0)
    const isDone = isSame(team.contents(judge), done)
    count[isDone ? "done" : "old"]++
    f.equal(`${what}: pages that are left`, pagesLeft(), isDone ? leftAfter : leftBefore)
    model.bytes = isDone ? done : old
    model.position = isDone ? moved : position
    team.compare(what, judge)
  }
  f.isTrue("it never had pages when it was lost", count.held > 0)
  f.isTrue(`${count.old} times nothing`, count.old > 0)
  f.isTrue(`${count.done} times everything`, count.done > 0)
  return most
}

const chosen = coreNamed(process.env.LAB_CORE)
stopClock()
await chooseCore(chosen, coreFile)
await runCases(cases, (name) => chosen !== Core.CHECKED && NEEDS_CHECKS.has(name))

/**
 * Writes when there is little room. The disk Worker can make some in the cache, and then a write waits for that. Nobody can in a
 * volume that has as many pages as it may, and then the part that fits is written, as on Linux. All of it in Rust, and in a
 * process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/little-room.ts [CASE...]`.
 */
import { requiredVolumes } from "./volume-calls.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { repair } from "../../../../../lab/combined/core/stops.ts"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { Open, Whence } from "../../../kernel/abi/wire.ts"
import type { RustCore } from "../core.ts"
import { ActsAs, Answer } from "../../../kernel/core/shared-numbers.ts"
import {
  FIRST_VOLUME,
  InodeField,
  LOAD_ROOM,
  LoadField,
  MountField,
  PAGE,
  ROOM_TRIES,
  DIRECT_PAGES as DIRECT,
  Head,
} from "../../../kernel/tables/store.ts"
import { HeldPages } from "../../../kernel/core/tables.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { Errno } from "../../../kernel/tables/layout.ts"
import { FIRST_PROCESS_LOAD } from "../../../kernel/tables/memory.ts"
import { mountRow } from "../../../kernel/tables/mounts.ts"
import { OpenFlag, Errno as StoreErrno } from "../../../kernel/tables/files.ts"
import { copyOf, restore, tablesOf } from "../compared-tables.ts"
import { NearDisk } from "../late/near-disk.ts"
import { newWorker, OTHER, stopClock, WORKER, type World, worldOn } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { CheckedCore, TimedCore } from "./checked.ts"
import { coreFile } from "./files.ts"
import { answerAll, askedFor, type Cases, type Findings, isInRust, runCases } from "./findings.ts"
import { OwnPage } from "./own-page.ts"
import { BUFFER, Program } from "./program.ts"
import { chooseCore } from "./version.ts"

const PATH = "/open/file"
const WASM_PAGE = 65_536
/** No call waits so often. */
const MOST_PARKS = 5000
/** So many places one page of a map has. */
const IN_MAP = PAGE / Int32Array.BYTES_PER_ELEMENT
/** As many bytes as the stage holds. A longer write goes another way. */
const SHORT = 2 * PAGE

/** Where a write goes. */
const Way = { PLACE: "at a place", POSITION: "at the position", END: "at the end" } as const
type Way = (typeof Way)[keyof typeof Way]
interface Sizes {
  /** How many pages the cache has. */
  readonly cache: number
  /** The file is in a volume in memory, which may have so many. Otherwise it is on the disk. */
  readonly limit?: number
  /** Nothing is saved, and all files together may have so many pages. */
  readonly budget?: number
  /** Of the program's memory, for its longest write. */
  readonly bytes?: number
}

/** A program with an open file, and a real disk volume in the same Worker, which answers where the program would sleep. */
class Scene {
  readonly h: Hand
  readonly near: NearDisk
  readonly disk = new MemoryFile()
  readonly program: Program
  /** How often the last write slept. */
  parks = 0
  /** What has to be in the file. */
  model = new Uint8Array(0)
  private readonly memory: number
  private readonly volume: number
  readonly fds: Readonly<Record<Way, number>>
  private salt = 0
  constructor(
    private readonly f: Findings,
    { cache, limit, budget, bytes = 4 * WASM_PAGE }: Sizes,
  ) {
    const disks: NearDisk[] = []
    const world = worldOn(
      (memory, at) =>
        void disks.push(new NearDisk(memory, at, false, this.disk, budget, budget !== undefined)),
      { pages: cache },
    )
    this.near = disks[0]!
    this.h = new Hand(false).with(world)
    this.volume =
      limit === undefined ? FIRST_VOLUME : requiredVolumes(world).mount("/open", { pages: limit })
    this.memory = Math.ceil(bytes / WASM_PAGE) + 1
    this.program = this.programIn(this.h)
    const open = (appends: boolean): number =>
      this.h.open(PATH, { flags: Open.CREAT, write: true, appends })
    const fd = open(false)
    this.fds = { [Way.PLACE]: fd, [Way.POSITION]: fd, [Way.END]: open(true) }
  }
  private programIn(h: Hand): Program {
    const program = new Program(h, this.memory)
    program.onPark = () => {
      if (++this.parks > MOST_PARKS) throw new Error("it asks for ever")
      this.serve()
    }
    return program
  }
  private serve(): void {
    const { near, h } = this
    near.disk.serveLoads()
    if (h.head(Head.SYNC_WANT) !== h.head(Head.SYNC_DONE)) near.disk.commit()
    // Of its own accord the disk Worker saves too when so many pages have changed.
    const isCrowded = h.head(Head.DIRTY_PAGE_COUNT) > h.world.at.pages / 4
    if (isCrowded && !this.disk.isDiskFull) near.disk.putDown()
  }
  end(): void {
    this.near.end()
  }
  /** How many pages the volume has. */
  get pages(): number {
    const { w } = this.h.world.files
    return w[mountRow(this.volume) + MountField.PAGES]!
  }
  /** How many of them are for the maps of files. */
  get maps(): number {
    return this.h.world.files.w[mountRow(FIRST_VOLUME) + MountField.MAPS]!
  }
  /** How many pages of the cache nobody has. */
  get free(): number {
    return this.h.head(Head.PAGES_LEFT)
  }
  /** Nothing of the file stays in memory that can leave it. */
  makeCold(): void {
    const before = this.free
    this.near.forget()
    this.f.isTrue("no page has left memory", this.free > before)
  }
  /** `length` bytes that are in no write before this one. */
  bytes(length: number): Uint8Array {
    const salt = ++this.salt * 7
    return Uint8Array.from({ length }, (_, at) => 1 + ((salt + (at >> 5)) % 250))
  }
  /** Makes the call, and answers how many bytes it has written. It has to say `ENOSPC` when there are none. */
  call(program: Program, way: Way, place: number, bytes: Uint8Array): number {
    const { f, h } = this
    const { core } = h.world.kernel
    if (core instanceof CheckedCore) core.tally.clear()
    this.parks = 0
    const what = `${bytes.length} bytes ${way}, ${place}`
    if (way === Way.POSITION) f.equal("the seek", program.seekTo(this.fds[way], place), 0)
    program.bytes.set(bytes, BUFFER)
    program.list([BUFFER, bytes.length])
    const fd = this.fds[way]
    const errno = way === Way.PLACE ? program.writeAt(fd, place) : program.write(fd)
    const count = errno === 0 ? (program.moved ?? -1) : 0
    f.equal(what, errno, count > 0 ? 0 : Errno.NOSPC)
    if (way === Way.POSITION) {
      const position = program.seek(fd, 0, Whence.CUR)
      f.equal(`${what}: the seek`, position, 0)
      f.equal(`${what}: the position`, h.world.by.seek(h.task, fd, 0, Whence.CUR), place + count)
    }
    isInRust(f, h, "fd_write", "fd_pwrite")
    return count
  }
  /** What the page hears when it asks whether so many bytes can take the place of contents that are elsewhere. */
  hasRoom(bytes: number, fd = this.fds[Way.PLACE]): number {
    const { h } = this
    return (h.world.kernel.core as RustCore).hasRoom(h.task.slot, fd, bytes)
  }
  /** Writes that and expects that all of it goes in, or only the first `count` bytes. */
  write(way: Way, place: number, length: number, count = length): void {
    const bytes = this.bytes(length)
    const got = this.call(this.program, way, place, bytes)
    this.f.equal(`${length} bytes ${way}, ${place}: the count`, got, count)
    this.put(place, bytes.subarray(0, got))
  }
  cut(size: number): void {
    this.f.equal(`a cut to ${size}`, this.program.resize(this.fds[Way.PLACE], size), 0)
    this.model = this.model.slice(0, size)
  }
  put(place: number, bytes: Uint8Array): void {
    if (bytes.length === 0) return
    const model = new Uint8Array(Math.max(this.model.length, place + bytes.length))
    model.set(this.model)
    model.set(bytes, place)
    this.model = model
  }
  contents(): Uint8Array {
    const { program, fds, f } = this
    const each = program.bytes.length - BUFFER
    const parts: Uint8Array[] = []
    for (let at = 0; ; at += each) {
      program.list([BUFFER, each])
      f.equal(`a read at ${at}`, program.readAt(fds[Way.PLACE], at), 0)
      const count = program.moved ?? 0
      parts.push(program.bytes.slice(BUFFER, BUFFER + count))
      if (count < each) return new Uint8Array(Buffer.concat(parts))
    }
  }
  check(what: string): void {
    const { f, h, model } = this
    const got = this.contents()
    f.equal(`${what}: the size`, got.length, model.length)
    f.equal(`${what}: the first wrong byte`, firstWrong(got, model), -1)
    f.isWhole(h)
  }
  /**
   * What is at each place of the file, as the tables have it: the bytes of a page, or a word that leads nowhere in memory. Nobody has
   * to bring anything for that, and no program has to have the file open.
   */
  look(): readonly (Uint8Array | number)[] {
    const { world } = this.h
    const { at } = world
    const { w } = world.files
    const pageAt = (page: number): number => at.page + (page * PAGE) / Int32Array.BYTES_PER_ELEMENT
    const inode = at.inode + world.rowOf(PATH) * InodeField.WORDS
    const map = w[inode + InodeField.INDIRECT]!
    const words = Array.from(
      w.subarray(inode + InodeField.DIRECT, inode + InodeField.DIRECT + DIRECT),
    )
    if (map > 0) words.push(...w.subarray(pageAt(map), pageAt(map) + IN_MAP))
    return words.map((word) =>
      word > 0 ? new Uint8Array(w.buffer, w.byteOffset + pageAt(word) * 4, PAGE).slice() : word,
    )
  }
  /** Makes the write in a Worker of its own, which ends at the step with the number `last` or where it waits. */
  private writeUntil(last: number, { way, place, length }: Losing, salt: number): Ended {
    const { h } = this
    const { world } = h
    const { kernel, at, tasks } = world
    this.salt = salt
    const bytes = this.bytes(length)
    let [steps, isReady] = [0, false]
    const step = (): void => {
      if (isReady && steps++ === last) throw new Lost()
    }
    h.with(newWorker(kernel.memory, at, WORKER, tasks, step))
    const program = this.programIn(h)
    program.onPark = () => {
      throw new Lost()
    }
    isReady = true
    const isWhole = !isLost(() => void this.call(program, way, place, bytes))
    isReady = false
    h.with(world)
    return { steps, isWhole }
  }
  /**
   * Ends the Worker of a write at each of its steps. Then somebody else takes the lock over and buries it. That closes the files of its
   * programs and gives its pages back.
   */
  loseAt(losing: Losing): void {
    const { f, h, salt } = this
    const { kernel, at, tasks } = h.world
    const judge = newWorker(kernel.memory, at, OTHER, tasks)
    const live = tablesOf(h.world)
    const before = copyOf(live)
    const old = this.look()
    const free = { old: this.free, done: 0 }
    const { steps, isWhole } = this.writeUntil(Infinity, losing, salt)
    f.equal("it is one change", isWhole, losing.isOne)
    const done = this.look()
    free.done = this.free
    const seen = { old: 0, done: 0 }
    for (let last = 0; last < steps && f.wrong.length === 0; last++) {
      restore(live, before)
      const { way, place, length } = losing
      const what = `${length} bytes ${way}, ${place}, stopped at step ${last} of ${steps}`
      f.isTrue(`${what}: it goes on`, !this.writeUntil(last, losing, salt).isWhole)
      const { lock } = judge.files
      if (lock.holder === WORKER + 1) repair.with(judge, WORKER)
      if (lock.holder !== 0) throw new Error(`${what}: ${lock.holder} still has the lock`)
      bury(judge, WORKER)
      f.equal(`${what}: pages that the Worker still has`, h.head(Head.HELD + WORKER), 0)
      const got = this.look()
      const end = isLike(got, old) ? "old" : "done"
      seen[end]++
      f.isTrue(
        `${what}: the file is as it was or as it was to be`,
        end === "old" || isLike(got, done),
      )
      f.equal(`${what}: free pages`, this.free, free[end])
      f.isWhole(h)
    }
    f.isTrue(`${seen.old} times before it, ${seen.done} times after it`, seen.old * seen.done > 0)
    restore(live, before)
  }
}
/** As the page does it once a Worker is gone and nobody has the lock because of it. */
function bury({ kernel: { core } }: World, gone: number): void {
  if (!(core instanceof TimedCore)) throw new Error("no Rust core to bury a Worker")
  core.bury(gone)
  while (core.reapStep());
}
/** A write that is cut short. */
interface Losing {
  readonly way: Way
  readonly place: number
  readonly length: number
  /** It is one change. Otherwise it waits for the disk after the first one, and is looked at up to there. */
  readonly isOne: boolean
}
interface Ended {
  readonly steps: number
  readonly isWhole: boolean
}
function isLike(
  one: readonly (Uint8Array | number)[],
  other: readonly (Uint8Array | number)[],
): boolean {
  const isAlike = (got: Uint8Array | number, at: number): boolean => {
    const want = other[at]
    return got instanceof Uint8Array && want instanceof Uint8Array
      ? isSame(got, want)
      : got === want
  }
  return one.length === other.length && one.every(isAlike)
}
const isSame = (one: Uint8Array, other: Uint8Array): boolean => Buffer.compare(one, other) === 0
function firstWrong(got: Uint8Array, want: Uint8Array): number {
  return isSame(got, want) ? -1 : got.findIndex((byte, at) => byte !== want[at])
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

/** How many bytes `work` copies into pages that no file has yet. */
function copiedBy(work: () => void): number {
  const { add } = HeldPages.prototype
  let copied = 0
  HeldPages.prototype.add = function (this: HeldPages, bytes: Uint8Array) {
    add.call(this, bytes)
    copied += bytes.length
  }
  try {
    work()
    return copied
  } finally {
    HeldPages.prototype.add = add
  }
}

/** Whether 4 pages of a file get new bytes with one write, by the page or a program, when `left` pages are free and no more come. */
function isWhole(f: Findings, left: number, isByPage: boolean): boolean {
  const [LENGTH, PLACE] = [4 * PAGE, (DIRECT + 2) * PAGE]
  const scene = new Scene(f, { cache: 64 })
  const { h, program } = scene
  const { rust } = new OwnPage(h.world)
  const handle = rust.open(PATH, OpenFlag.WRITE, 0, { acts: ActsAs.Itself })!
  const writtenByPage = (): number | undefined => {
    const bytes = scene.bytes(LENGTH)
    let count = rust.write(handle, bytes, PLACE)
    for (; count === BLOCK; count = rust.write(handle, bytes, PLACE)) answerAll(h)
    rust.over()
    return count
  }
  f.equal("the first write", writtenByPage(), LENGTH)
  // The disk answers, but it makes no room.
  program.onPark = () => answerAll(h)
  const filler = h.open("/open/filler", { flags: Open.CREAT, write: true })
  program.list([BUFFER, PAGE])
  while (h.head(Head.PAGES_LEFT) > left && program.write(filler) === 0);
  const count = isByPage
    ? writtenByPage()
    : scene.call(program, Way.PLACE, PLACE, scene.bytes(LENGTH))
  f.isWhole(h)
  scene.end()
  return count === LENGTH
}

/** Writes of several lengths behind a file of 5 pages that has `size` bytes, in a volume with room for `left` pages more. */
function fillsUp(f: Findings, way: Way, size: number, left: number): void {
  const limit = 5 + left
  for (const length of [1000, PAGE, 5000, SHORT, SHORT + 1, 20_000]) {
    const scene = new Scene(f, { cache: 256, limit })
    scene.write(way, 0, size)
    const fits = Math.min(length, limit * PAGE - size)
    scene.write(way, size, length, fits)
    const what = `${length} bytes ${way}, ${size} and room for ${left} pages`
    if (fits < length) scene.write(way, size + fits, length, 0)
    f.equal(`${what}: pages`, scene.pages, Math.ceil((size + fits) / PAGE))
    scene.check(what)
    scene.end()
  }
}

/** Other users hold the free pages. At each wait they release only what the disk was asked to make available. */
function withRequestedRoom(scene: Scene, write: () => number): number {
  const { h, program } = scene
  const { store } = h.world
  const load = Head.LOADS + (FIRST_PROCESS_LOAD + h.task.slot) * LoadField.WORDS
  const serve = program.onPark
  let held = store[Head.PAGES_LEFT]!
  store[Head.PAGES_LEFT] = 0
  program.onPark = () => {
    if (askedFor(h) !== LOAD_ROOM) throw new Error("expected a request for room")
    if (++scene.parks > MOST_PARKS) throw new Error("it asks for ever")
    const more = Math.max(0, store[load + LoadField.COUNT]! - store[Head.PAGES_LEFT]!)
    if (more > held) throw new Error("the cache cannot hold the requested pages")
    held -= more
    store[Head.PAGES_LEFT]! += more
    answerAll(h)
  }
  try {
    const count = write()
    if (scene.parks === 0) throw new Error("the write never asked for room")
    return count
  } finally {
    store[Head.PAGES_LEFT]! += held
    program.onPark = serve
  }
}

/** Fill the saved volume with dirty pages the disk cannot take. The memory mount
 * must finish with just the space the saved writer leaves for it. */
function withFullDisk(scene: Scene, write: () => number): number {
  const { h, program, disk, near } = scene
  const filler = h.open("/home/u/pub/filler", { flags: Open.CREAT, write: true })
  if (filler < 0) throw new Error(`open filler: ${filler}`)
  near.forget()
  disk.isDiskFull = true
  program.list([BUFFER, PAGE])
  let errno = program.write(filler)
  for (let n = 1; n < h.world.at.pages && errno === 0; n++) errno = program.write(filler)
  if (errno !== Errno.NOSPC) throw new Error(`fill the disk: ${errno}`)
  // Four pages for loads, eight for other writers, then eight for data and three for maps.
  const reserve = 4 + 8
  const left = h.head(Head.PAGES_LEFT)
  if (left !== reserve + 8 + 3) throw new Error(`the saved writer left ${left} pages`)
  const count = write()
  if (h.head(Head.PAGES_LEFT) < reserve) throw new Error("the write spent the reserve")
  return count
}

/** The movement pages come out of the smallest step. Check that a short write
 * has not committed a prefix when it waits. */
function writeStep(scene: Scene, way: Way, place: number, bytes: Uint8Array): number {
  const { h, program } = scene
  const moving = way === Way.PLACE ? 0 : 2
  const short = h.world.at.pages / 16 - moving
  const { at, store } = h.world
  const version = at.inode + h.world.rowOf(PATH) * InodeField.WORDS + InodeField.CONTENTS
  const contents = () => store.subarray(version, version + 2).join()
  const before = contents()
  const serve = program.onPark
  program.onPark = () => {
    if (bytes.length <= short * PAGE && contents() !== before)
      throw new Error("a partial write was visible during the wait")
    serve()
  }
  try {
    return scene.call(program, way, place, bytes)
  } finally {
    program.onPark = serve
  }
}

function writeAcrossMap(
  f: Findings,
  sizes: Sizes,
  way: Way,
  first: number,
  pages: number,
  withRoom = withRequestedRoom,
): void {
  const scene = new Scene(f, sizes)
  const { program, fds, h } = scene
  const fd = fds[way]
  const place = first * PAGE
  const bytes = scene.bytes(pages * PAGE)
  const where = sizes.limit === undefined ? "saved" : "memory"
  const what = `${where}, ${pages} pages ${way}, first ${first}`
  try {
    f.equal("extend without allocating pages", program.resize(fd, place), 0)
    if (way === Way.POSITION) f.equal("share the position", program.dup(fd, 9), 9)
    const count = withRoom(scene, () => writeStep(scene, way, place, bytes))
    f.equal(`${what}: count after ${scene.parks} waits`, count, bytes.length)
    if (count !== bytes.length) return
    f.equal(`${what}: size`, h.look(PATH).size, place + count)
    program.bytes.fill(0, BUFFER, BUFFER + count)
    program.list([BUFFER, count])
    f.equal(`${what}: read`, program.readAt(fd, place), 0)
    f.equal(`${what}: read count`, program.moved, count)
    f.equal(`${what}: bytes`, firstWrong(program.bytes.subarray(BUFFER, BUFFER + count), bytes), -1)
    f.isWhole(h)
  } finally {
    scene.end()
  }
}

const cases: Cases = {
  "the requested room covers the copy and all new map pages"(f) {
    const cache = 128
    // One indirect page, a double map and its leaf, or three pages across a boundary.
    const branch = DIRECT + IN_MAP
    const starts = [DIRECT, branch, branch - 1, branch + IN_MAP - 1]
    const ranges = starts.flatMap((first) => [7, 8, 9].map((pages) => ({ first, pages })))
    for (const sizes of [{ cache }, { cache, limit: cache }])
      for (const way of Object.values(Way))
        for (const { first, pages } of ranges) writeAcrossMap(f, sizes, way, first, pages)
  },
  "a full disk need not reserve the same map again on the next step"(f) {
    writeAcrossMap(f, { cache: 128, limit: 128 }, Way.PLACE, DIRECT, 16, withFullDisk)
  },
  "a full disk leaves room for the memory mount to grow its map"(f) {
    const sizes = { cache: 128, limit: 128 }
    const branch = DIRECT + IN_MAP
    for (const way of Object.values(Way))
      for (const first of [DIRECT, branch, branch - 1, branch + IN_MAP - 1])
        for (const pages of [6, 8]) writeAcrossMap(f, sizes, way, first, pages, withFullDisk)
  },
  "long writes into a cache that is full wait for the disk, one after the other"(f) {
    const [WRITES, LENGTH, PLACES] = [40, 60_000, 30]
    const WAYS = [Way.PLACE, Way.POSITION, Way.END]
    for (const cache of [64, 256])
      for (const limit of [undefined, 4096]) {
        const scene = new Scene(f, { cache, ...(limit !== undefined && { limit }) })
        let parks = 0
        for (let i = 0; i < WRITES && f.wrong.length === 0; i++) {
          const way = WAYS[i % WAYS.length]!
          const place = (i % PLACES) * LENGTH + (i % 2) * 1000
          scene.write(way, way === Way.END ? scene.model.length : place, LENGTH)
          parks += scene.parks
        }
        f.isTrue(`${cache} pages, limit ${limit}: nobody waited`, parks > 0)
        scene.check(`${cache} pages, limit ${limit}`)
        scene.end()
      }
  },
  "one write waits for the disk more often than a step of it may"(f) {
    const LENGTH = 8 * 1024 * 1024
    const scene = new Scene(f, { cache: 64, bytes: LENGTH })
    scene.write(Way.POSITION, 100, LENGTH)
    f.isTrue(`it waited ${scene.parks} times`, scene.parks > ROOM_TRIES)
    scene.check("afterwards")
    scene.end()
  },
  "up to 256 KiB are one change, however few pages are free"(f) {
    const [CACHE, LENGTH] = [2048, 64 * PAGE]
    const scene = new Scene(f, { cache: CACHE, bytes: 2 * LENGTH })
    const { h } = scene
    let [parks, writes] = [0, 0]
    for (let i = 0; i < CACHE / 16 && f.wrong.length === 0; i++) {
      const before = h.head(Head.CHANGES)
      scene.write(Way.PLACE, (i % 40) * LENGTH, LENGTH)
      parks += scene.parks
      if (scene.parks > 0) continue
      writes++
      f.equal(`write ${i}: changes`, h.head(Head.CHANGES) - before, 1)
    }
    f.isTrue(`${parks} waits and ${writes} writes without`, parks > 0 && writes > 0)
    scene.check("afterwards")
    scene.end()
  },
  "a write copies nothing before there is a page for the map of the file too"(f) {
    // Down to where it always has to wait, and up to where it never does.
    const [PART, FEWEST, MOST] = [4, 14, 34]
    let waits = 0
    for (let left = FEWEST; left <= MOST; left++) {
      const scene = new Scene(f, { cache: 64 })
      const { h, program } = scene
      const filler = h.open("/open/filler", { flags: Open.CREAT, write: true })
      program.list([BUFFER, PAGE])
      // Some stay free for others, and then this waits.
      while (h.head(Head.PAGES_LEFT) > left && scene.parks === 0) program.write(filler)
      const copied = copiedBy(() => scene.write(Way.PLACE, (DIRECT + 2) * PAGE, PART * PAGE))
      f.equal(`${left} pages left: bytes that were copied`, copied, PART * PAGE)
      waits += scene.parks
      scene.end()
    }
    f.isTrue(`it waited ${waits} times`, waits > 0 && waits < MOST - FEWEST)
  },
  "whoever has written much leaves the last pages to others, until everything is saved"(f) {
    // With 64 pages a write of 4 is much, and whoever has made one leaves 15 free, all others 11. Before it there are enough for it.
    const [CACHE, MUCH, BEFORE, AFTER] = [64, 4, 26, 15]
    for (const isSaved of [false, true]) {
      const scene = new Scene(f, { cache: CACHE })
      const { kernel, at, tasks, store: w } = scene.h.world
      // In another Worker, because each one counts what it takes itself.
      const { root } = newWorker(kernel.memory, at, OTHER, tasks)
      let files = 0
      const fill = (left: number): void => {
        while (w[Head.PAGES_LEFT]! > left)
          root.put(`/open/other${files++}`, new Uint8Array(PAGE), 0o666)
      }
      fill(BEFORE)
      // What it has taken to make this system doesn't count any more.
      scene.near.disk.commit()
      scene.write(Way.PLACE, 0, MUCH * PAGE)
      f.equal("the long write waited", scene.parks, 0)
      fill(AFTER)
      if (isSaved) scene.near.disk.commit()
      scene.write(Way.PLACE, MUCH * PAGE, 100)
      f.equal(`${isSaved ? "saved" : "not saved"}: the next one waited`, scene.parks > 0, !isSaved)
      scene.check(isSaved ? "saved" : "not saved")
      scene.end()
    }
  },
  "the page writes all at once with as few pages as a program"(f) {
    // Down to where neither can, and up to where nobody has to ask.
    const [FEWEST, MOST] = [14, 34]
    let whole = 0
    for (let left = FEWEST; left <= MOST; left++) {
      const byProgram = isWhole(f, left, false)
      f.equal(`${left} pages left: the page writes all`, isWhole(f, left, true), byProgram)
      if (byProgram) whole++
    }
    f.isTrue(`${whole} whole writes`, whole > 0 && whole < MOST - FEWEST)
  },
  "when the disk takes nothing more, a long write ends with what is in the file"(f) {
    const BEFORE = 1000
    const SMALL = { cache: 128, first: 0 } as const
    // Here a step can get fewer pages than it wants. One of the two comes to that, because the first bytes are half a step.
    const [LARGE, HALF] = [2048, 64 * PAGE]
    for (const { way, cache, first } of [
      { ...SMALL, way: Way.PLACE },
      { ...SMALL, way: Way.POSITION },
      { ...SMALL, way: Way.END },
      { cache: LARGE, first: 0, way: Way.END },
      { cache: LARGE, first: HALF, way: Way.END },
    ]) {
      const LENGTH = 2 * cache * PAGE
      const scene = new Scene(f, { cache, bytes: LENGTH })
      scene.write(way, 0, BEFORE)
      scene.near.disk.commit()
      scene.disk.isDiskFull = true
      if (first > 0) scene.write(way, BEFORE, first)
      const place = BEFORE + first
      const bytes = scene.bytes(LENGTH)
      const count = scene.call(scene.program, way, place, bytes)
      const what = `${way}, ${cache} pages, behind ${place} bytes`
      f.isTrue(`${what}: ${count} bytes`, count > SHORT && count < LENGTH)
      scene.put(place, bytes.subarray(0, count))
      scene.write(way, place + count, 20_000, 0)
      scene.disk.isDiskFull = false
      scene.near.disk.commit()
      scene.write(way, place + count, 20_000)
      scene.check(what)
      scene.end()
    }
  },
  "a write into a volume that is full goes through over pages that are there"(f) {
    // One page more than those that the file has in its own row, and the page of its map for that.
    const PAGES = DIRECT + 1
    const scene = new Scene(f, { cache: 256, limit: PAGES + 1 })
    scene.write(Way.PLACE, 0, PAGES * PAGE)
    f.equal("the volume is full", scene.pages, PAGES + 1)
    for (const isCold of [false, true])
      for (const [place, length] of [
        [0, 100],
        [100, PAGE],
        [0, SHORT],
        [PAGE, SHORT],
        [(DIRECT - 1) * PAGE, SHORT],
        [0, SHORT + 1],
        [2 * PAGE, 5 * PAGE],
        [100, (PAGES - 1) * PAGE],
        [0, PAGES * PAGE],
      ] as const) {
        if (isCold) scene.makeCold()
        const what = `${length} bytes at ${place}, ${isCold ? "on the disk" : "in memory"}`
        scene.write(Way.PLACE, place, length)
        f.equal(`${what}: pages`, scene.pages, PAGES + 1)
        scene.check(what)
      }
    // And one byte more than there is.
    scene.write(Way.PLACE, PAGES * PAGE - 100, 101, 100)
    scene.check("one byte too much")
    scene.end()
  },
  "a cut makes room for as much again, also when only the disk has the pages"(f) {
    const [PAGES, KEPT] = [DIRECT + 1, 2]
    for (const isCold of [false, true]) {
      const scene = new Scene(f, { cache: 256, limit: PAGES + 1 })
      scene.write(Way.PLACE, 0, PAGES * PAGE)
      if (isCold) scene.makeCold()
      scene.cut(KEPT * PAGE)
      const what = isCold ? "on the disk" : "in memory"
      f.equal(`${what}: pages`, scene.pages, KEPT)
      scene.write(Way.PLACE, KEPT * PAGE, PAGES * PAGE, (PAGES - KEPT) * PAGE)
      scene.check(what)
      scene.end()
    }
  },
  "a write into a volume with little room puts in what fits, and the next one says that there is none"(
    f,
  ) {
    for (const way of [Way.PLACE, Way.POSITION, Way.END])
      for (const size of [5 * PAGE, 4 * PAGE + 1000])
        for (const left of [0, 1, 2]) fillsUp(f, way, size, left)
  },
  "a page for the map of a file takes room too, and none is left behind when the bytes don't fit"(
    f,
  ) {
    const SIZE = DIRECT * PAGE - 100
    for (const length of [5000, SHORT, SHORT + 1, 20_000])
      for (const [left, fits] of [
        [1, 100],
        [2, 100 + PAGE],
      ] as const) {
        const scene = new Scene(f, { cache: 256, limit: DIRECT + left })
        scene.write(Way.PLACE, 0, SIZE)
        scene.write(Way.PLACE, SIZE, length, Math.min(length, fits))
        const what = `${length} bytes, and room for ${left} pages`
        f.equal(`${what}: pages of the map`, scene.maps, left - 1)
        f.equal(`${what}: pages`, scene.pages, DIRECT + 2 * (left - 1))
        scene.check(what)
        scene.end()
      }
  },
  "whether new contents have room is what their write finds"(f) {
    for (let limit = DIRECT - 1; limit < DIRECT + 4; limit++)
      for (let pages = limit - 2; pages < limit + 2; pages++) {
        const scene = new Scene(f, { cache: 256, limit })
        const bytes = scene.bytes(pages * PAGE)
        const answer = scene.hasRoom(bytes.length)
        const isWhole = scene.call(scene.program, Way.PLACE, 0, bytes) === bytes.length
        f.equal(`${pages} pages where there are ${limit}`, answer, isWhole ? 0 : -Errno.NOSPC)
        scene.end()
      }
  },
  "the map of a long file takes room too, and there is only so much for maps"(f) {
    const ONE_MAP = DIRECT + IN_MAP
    const CACHE = 256
    // Maps stay in the cache, and have half of it at the most.
    const MOST_MAPS = CACHE / 2
    /** The first map, the one that leads to the others, and those. */
    const WITH_MOST = ONE_MAP + (MOST_MAPS - 2) * IN_MAP
    for (const [limit, pages, answer] of [
      [ONE_MAP + 1, ONE_MAP, 0],
      [ONE_MAP, ONE_MAP, -Errno.NOSPC],
      [ONE_MAP + 4, ONE_MAP + 1, 0],
      [ONE_MAP + 3, ONE_MAP + 1, -Errno.NOSPC],
      [2 * WITH_MOST, WITH_MOST, 0],
      [2 * WITH_MOST, WITH_MOST + 1, -Errno.NOSPC],
    ] as const) {
      const scene = new Scene(f, { cache: CACHE, limit })
      f.equal(`${pages} pages where there are ${limit}`, scene.hasRoom(pages * PAGE), answer)
      scene.end()
    }
  },
  "on a disk nobody knows how much room there is until it has refused something"(f) {
    const scene = new Scene(f, { cache: 64 })
    const { w } = scene.h.world.files
    f.equal("nothing", scene.hasRoom(0), 0)
    f.equal("much", scene.hasRoom(2 ** 32), 0)
    f.equal("more than any file", scene.hasRoom(2 ** 33), -StoreErrno.FBIG)
    f.equal("no open file", scene.hasRoom(0, 99), -Errno.BADF)
    w[Head.FULL] = Errno.NOSPC
    f.equal("on a full disk", scene.hasRoom(1), Answer.NEEDS)
    f.equal("nothing on a full disk", scene.hasRoom(0), 0)
    w[Head.FULL] = 0
    scene.end()
  },
  "a save shows how much room there is again in memory, and nobody asks for one that can't help"(
    f,
  ) {
    const BUDGET = 64
    const WRITTEN = 5
    const scene = new Scene(f, { cache: 256, budget: BUDGET })
    const { disk } = scene.near
    const most = (): number => {
      let pages = 1
      while (scene.hasRoom(pages * PAGE) === 0) pages++
      return pages - 1
    }
    disk.commit()
    const before = most()
    f.isTrue("there is room", before > WRITTEN)
    scene.write(Way.PLACE, 0, WRITTEN * PAGE)
    f.equal("room beside what is written", most(), before - WRITTEN)
    f.equal("a save could help", scene.hasRoom(before * PAGE), Answer.NEEDS)
    f.equal("none could", scene.hasRoom((BUDGET + 1) * PAGE), -Errno.NOSPC)
    disk.commit()
    f.equal("it didn't", scene.hasRoom(before * PAGE), -Errno.NOSPC)
    scene.cut(0)
    f.equal("another one could", scene.hasRoom(before * PAGE), Answer.NEEDS)
    disk.commit()
    f.equal("it did", scene.hasRoom(before * PAGE), 0)
    scene.check("afterwards")
    scene.end()
  },
  "a Worker that is lost at any step of such a write leaves all of it in the file, or nothing"(f) {
    const SIZE = 4 * PAGE + 1000
    const LIMIT = 6
    for (const way of [Way.PLACE, Way.POSITION, Way.END])
      for (const length of [SHORT, 20_000]) {
        const scene = new Scene(f, { cache: 64, limit: LIMIT })
        scene.write(way, 0, SIZE)
        scene.loseAt({ way, place: SIZE, length, isOne: true })
        scene.end()
      }
    // Over pages that only the disk has. With so small a cache one change has 4 of them at most.
    for (const length of [SHORT, 4 * PAGE]) {
      const scene = new Scene(f, { cache: 64, limit: LIMIT })
      scene.write(Way.PLACE, 0, LIMIT * PAGE)
      scene.makeCold()
      scene.loseAt({ way: Way.PLACE, place: PAGE, length, isOne: true })
      scene.end()
    }
  },
  "a Worker that is lost at any step of a write in parts leaves whole parts"(f) {
    // With 64 pages a part has 4 at least, and 21 stay free for others.
    const [CACHE, PART, STAY] = [64, 4, 21]
    const LENGTH = 12 * PAGE
    const scene = new Scene(f, { cache: CACHE })
    const { h, program } = scene
    scene.write(Way.PLACE, 0, LENGTH)
    scene.near.forget()
    const filler = h.open("/open/filler", { flags: Open.CREAT, write: true })
    program.list([BUFFER, PAGE])
    while (h.head(Head.PAGES_LEFT) > STAY + PART + 1) program.write(filler)
    scene.loseAt({ way: Way.PLACE, place: 0, length: LENGTH, isOne: false })
    scene.end()
  },
}

const chosen = coreNamed(process.env.LAB_CORE)
stopClock()
await chooseCore(chosen, coreFile)
// Only the build for tests can be stopped at each store.
await runCases(cases, (name) => chosen !== Core.CHECKED && name.includes("lost at any step"))

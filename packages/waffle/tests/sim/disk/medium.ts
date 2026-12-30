import type { Aim } from "./aims.ts"
import { type Loss, Losses } from "./doubt.ts"
import { BLOCK, recordIn, ROOT_BYTES, WholeRoots } from "./whole-roots.ts"

/** What a disk writes whole or not at all. */
export const SECTOR = 512
/** The operating system keeps, writes and forgets whole pages of a file. */
const PAGE_SECTORS = BLOCK / SECTOR
/** Where the two root records begin. */
const ROOT_SECTORS = [0, PAGE_SECTORS] as const

/** Contents by sector number. A sector that is missing holds zeros. Sectors are never changed in place. */
type Sectors = Map<number, Uint8Array>

const EventKind = { WRITE: "write", RESIZE: "resize" } as const

interface UnsavedWrite {
  readonly kind: typeof EventKind.WRITE
  /** Each sector as it was right after this write, so that an older version can be the one that survives. */
  readonly sectors: Sectors
  /** The file's length then. */
  readonly size: number
  /** What it is about, when a case wants to pick it by that. */
  readonly kinds: readonly Aim[]
  /** Only zeros where nothing ever was. */
  readonly isIdle: boolean
}
interface UnsavedResize {
  readonly kind: typeof EventKind.RESIZE
  readonly size: number
}
type Unsaved = UnsavedWrite | UnsavedResize

/** Which of the writes since the last flush reached the disk. */
export const Survival = {
  NONE: "none",
  ALL: "all",
  /** The newest write alone. `at` counts back from it. */
  ONLY: "only",
  /** All but one. `at` counts back from the newest. */
  EXCEPT: "except",
  /** The oldest ones, up to `at`. */
  FIRST: "first",
  /** Drawn for each write, and for some of them by sector. */
  MIXED: "mixed",
} as const
export type Survival = (typeof Survival)[keyof typeof Survival]

export interface Survivors {
  readonly kind: Survival
  readonly at: number
  /** For one that is lost or arrives alone: `at` counts only the writes about this, from the newest one back. */
  readonly what?: Aim
  /** How many of the newest changes of the file's length are lost. */
  readonly lengthsLost: number
}

export const NOTHING_SURVIVES: Survivors = { kind: Survival.NONE, at: 0, lengthsLost: 0 }

/** What becomes of the writes that a failed flush did not save. */
export const AfterFailure = {
  /** Linux: they count as saved, so that no later flush writes them, and reads go on to show them. */
  FORGOTTEN: "forgotten",
  /** They still wait, and a later flush can save them. */
  WAITING: "waiting",
} as const
export type AfterFailure = (typeof AfterFailure)[keyof typeof AfterFailure]

export type Pick = (stream: string, options: number) => number

/** How much of one write survives. */
const Fate = { LOST: 0, KEPT: 1, BY_SECTOR: 2, COUNT: 3 } as const

/** When so many are lost, no length says how long the file was before. */
const MANY_LENGTHS = 2

const EMPTY_SECTOR = new Uint8Array(SECTOR)

/** As much as a mount reads at once. Most of that was never written, and goes to new memory. */
const ZEROS = new Uint8Array(1 << 20)
const isEmpty = (bytes: Uint8Array): boolean =>
  Buffer.compare(bytes, ZEROS.subarray(0, bytes.length)) === 0
/** New memory is only looked at. The system would have to find real pages for zeros written there, which took half of all time. */
function clear(bytes: Uint8Array): void {
  if (bytes.length === ZEROS.length && isEmpty(bytes)) return
  bytes.fill(0)
}

/**
 * One file on a disk, with what the operating system still has to write to it. Programs read what
 * they wrote, saved or not. Only a flush that succeeds makes it stay, whatever happens to the machine.
 */
export class Medium {
  private cached: Sectors = new Map()
  private saved: Sectors = new Map()
  private cachedSize = 0
  private savedSize = 0
  private unsaved: Unsaved[] = []
  /** Sectors that a failed flush lost, though reads still show them. */
  private forgotten = new Set<number>()
  /** The blocks of them that the disk doesn't have, also after they were written again, until a flush has saved that. */
  private losses = new Losses()
  private readonly shown = (block: number): Uint8Array => blockIn(this.cached, block)
  private readonly certain = (block: number): Uint8Array => blockIn(this.settled, block)
  /** So many flushes have returned. */
  flushes = 0
  /** What each of the last flushes brought, oldest first, and what the disk surely had before the first of them. */
  private recent: (readonly Unsaved[])[] = []
  private settled: Sectors = new Map()
  private settledSize = 0
  private wholeRoots = new WholeRoots()
  /** Sectors that some write has brought, here or in a copy, whatever became of it. */
  private touched = new Set<number>()
  /** A whole root record has been on this disk for certain once: no power cut could take it any more, or one had left it. */
  private hadRoot = false

  /** For so many of the last flushes the disk does not promise that they arrive, or in which order. */
  constructor(private readonly loose = 0) {}

  get size(): number {
    return this.cachedSize
  }

  /** Whether a power cut now could take anything away. */
  get isSaved(): boolean {
    return this.unsaved.length === 0 && this.forgotten.size === 0
  }

  /** Blocks that a failed flush has lost, and that the disk does not have yet. Reads still show them. */
  get lost(): readonly Loss[] {
    return this.losses.all.filter(({ isGone }) => !isGone)
  }
  /** Those that a power cut has taken, and of which the page has heard. */
  get gone(): readonly Loss[] {
    return this.losses.all.filter(({ isGone, told }) => isGone && told !== undefined)
  }
  /** Those of which it has not heard yet. */
  get missing(): readonly Loss[] {
    return this.losses.all.filter(({ isGone, told }) => isGone && told === undefined)
  }
  /** This has never got to the disk, and a mount goes by a commit that needs it. */
  miss(block: number, bytes: Uint8Array): void {
    this.losses.miss(block, bytes)
  }
  /** What the page has heard of this block, as long as it may be missing. */
  doubtOf(block: number): Loss | undefined {
    const loss = this.losses.of(block)
    return loss?.told === undefined ? undefined : loss
  }
  /** The device does not give this lost block any more. The page of a mount that shows this hears since when changes may be missing. */
  tell(block: number, since: number, shown: string): void {
    this.losses.tell(block, since, shown)
  }
  /** A mount finds something in these blocks that was not there before. */
  renew(blocks: Iterable<number>): void {
    this.losses.renewed(blocks, this.shown)
    this.losses.saved(this.certain)
  }
  /** Blocks that the disk may not have, or not for certain. */
  get unsure(): ReadonlySet<number> {
    const events = this.recent.flat().concat(this.unsaved)
    const sectors = events.flatMap((event) =>
      event.kind === EventKind.WRITE ? Array.from(event.sectors.keys()) : [],
    )
    const known = this.losses.all.map(({ block }) => block)
    return new Set(sectors.concat(Array.from(this.forgotten)).map(blockWith).concat(known))
  }

  copy(): Medium {
    const other = new Medium(this.loose)
    other.cached = new Map(this.cached)
    other.saved = new Map(this.saved)
    other.cachedSize = this.cachedSize
    other.savedSize = this.savedSize
    other.unsaved = this.unsaved.slice()
    other.forgotten = new Set(this.forgotten)
    other.losses = this.losses.copy()
    other.flushes = this.flushes
    other.recent = this.recent.slice()
    other.settled = new Map(this.settled)
    other.settledSize = this.settledSize
    other.wholeRoots = this.wholeRoots
    other.touched = this.touched
    other.hadRoot = this.hadRoot
    return other
  }

  read(into: Uint8Array, at: number): number {
    const length = Math.max(0, Math.min(into.length, this.cachedSize - at))
    clear(into.subarray(0, length))
    for (let done = 0; done < length;) {
      const within = (at + done) % SECTOR
      const count = Math.min(SECTOR - within, length - done)
      const sector = this.cached.get(Math.floor((at + done) / SECTOR))
      if (sector)
        into.set(count === SECTOR ? sector : sector.subarray(within, within + count), done)
      done += count
    }
    return length
  }

  write(from: Uint8Array, at: number, kinds: readonly Aim[] = []): void {
    if (from.length === 0) return
    if (at + from.length > this.cachedSize) this.resize(at + from.length)
    const sectors: Sectors = new Map()
    const needless = this.needless(from, at)
    for (let done = needless; done < from.length;) {
      const number = Math.floor((at + done) / SECTOR)
      const within = (at + done) % SECTOR
      const count = Math.min(SECTOR - within, from.length - done)
      const sector = (this.cached.get(number) ?? EMPTY_SECTOR).slice()
      sector.set(from.subarray(done, done + count), within)
      sectors.set(number, sector)
      done += count
    }
    const record = recordIn(from, at)
    if (record) this.wantRoot(record)
    this.takeForgotten(sectors)
    for (const [number, sector] of sectors) {
      this.cached.set(number, sector)
      this.touched.add(number)
    }
    if (this.losses.size > 0)
      this.losses.wrote(new Set(Array.from(sectors.keys(), blockWith)), this.shown)
    const isIdle = needless > 0
    this.unsaved.push({ kind: EventKind.WRITE, sectors, size: this.cachedSize, kinds, isIdle })
  }
  /** No program could tell whether what no flush has covered yet arrives, or only by the file's length. */
  get isIdle(): boolean {
    const isSo = (event: Unsaved): boolean => event.kind === EventKind.WRITE && event.isIdle
    return this.unsaved.length > 0 && this.unsaved.every(isSo)
  }
  /**
   * So many bytes of a write change nothing, whether they arrive or not: zeros where nothing ever was. The store sets room aside
   * with many of them. The last sector stays, because it can make the file longer.
   */
  private needless(from: Uint8Array, at: number): number {
    if (at % SECTOR !== 0 || from.length % SECTOR !== 0) return 0
    const first = at / SECTOR
    const count = from.length / SECTOR
    for (let index = 0; index < count; index++) if (this.touched.has(first + index)) return 0
    return isEmpty(from) ? from.length - SECTOR : 0
  }

  /** The system writes whole pages, so a write next to a forgotten sector saves that one too. */
  private takeForgotten(sectors: Sectors): void {
    if (this.forgotten.size === 0) return
    const pages = new Set(Array.from(sectors.keys(), (number) => Math.floor(number / PAGE_SECTORS)))
    for (const number of Array.from(this.forgotten)) {
      if (!pages.has(Math.floor(number / PAGE_SECTORS))) continue
      this.forgotten.delete(number)
      if (!sectors.has(number)) sectors.set(number, this.cached.get(number) ?? EMPTY_SECTOR)
    }
  }

  resize(size: number): void {
    dropPast(this.cached, size)
    for (const number of Array.from(this.forgotten)) {
      if (number * SECTOR >= size) this.forgotten.delete(number)
    }
    this.cachedSize = size
    this.unsaved.push({ kind: EventKind.RESIZE, size })
  }

  flush(): void {
    this.flushes += 1
    this.save(this.unsaved, this.unsaved.length)
    this.recent.push(this.unsaved)
    this.unsaved = []
    if (this.recent.length > this.loose) this.settle(this.recent.shift()!)
  }
  private settle(events: readonly Unsaved[]): void {
    this.settledSize = bring(events, events.length, this.settled, this.settledSize)
    this.losses.saved(this.certain)
    this.noteRoot()
  }
  private noteRoot(): void {
    this.hadRoot ||= this.hasRootIn(this.settled)
  }
  private hasRootIn(sectors: Sectors): boolean {
    return ROOT_SECTORS.some((root) => this.wholeRoots.isWhole(sectors.get(root) ?? EMPTY_SECTOR))
  }
  /** Somebody begins to write this record. It can arrive in several parts, or not all of it. */
  wantRoot(record: Uint8Array): void {
    this.wholeRoots.want(record)
  }
  isWholeRecord(bytes: Uint8Array): boolean {
    return this.wholeRoots.isWhole(bytes)
  }
  /** The whole ones that a program finds. */
  wholeRecords(): readonly Uint8Array[] {
    const found = ROOT_SECTORS.map((root) => this.cached.get(root) ?? EMPTY_SECTOR)
    return found
      .filter((sector) => this.wholeRoots.isWhole(sector))
      .map((sector) => sector.subarray(0, ROOT_BYTES))
  }
  /** A program finds a whole root record there, or the disk has had one for certain. */
  get mustHaveRoot(): boolean {
    return this.hadRoot || this.hasRootIn(this.cached)
  }

  /**
   * The machine stops, and of the last flushes some arrived and some did not, or only in part, as if their order had been
   * any other. `fates` says it for each of them and for what no flush has covered, oldest first. The length is one that the
   * file had once: it is a single number, and a write never makes this file longer. Only when many lengths are lost can a
   * write that arrives be the end of the file, as on a system that writes its lengths later than anything else.
   */
  cutLoosely(fates: readonly Survivors[], pick: Pick): void {
    this.saved = new Map(this.settled)
    this.savedSize = this.settledSize
    for (const [index, events] of this.recent.concat([this.unsaved]).entries()) {
      this.unsaved = events.slice()
      const survivors = fates[index]!
      const resizes = events.filter(({ kind }) => kind === EventKind.RESIZE).length
      const kept = this.keep(survivors, pick)
      const longest = Math.max(
        0,
        ...kept.map((event) =>
          event.kind === EventKind.WRITE && event.sectors.size > 0 ? event.size : 0,
        ),
      )
      this.save(kept, resizesKept(survivors, resizes))
      if (survivors.lengthsLost < MANY_LENGTHS) this.savedSize = Math.max(this.savedSize, longest)
    }
    this.start()
  }
  /** No power cut can take back what so many of the first flushes brought. */
  get certainFlushes(): number {
    return this.flushes - this.recent.length
  }
  /** Flushes that `cutLoosely` wants a fate for. */
  get flushesAtRisk(): number {
    return this.recent.length + 1
  }
  /** What a program finds is what the disk has, and nothing is on its way. */
  private start(): void {
    this.losses.cut((block) => blockIn(this.saved, block))
    this.unsaved = []
    this.recent = []
    this.forgotten.clear()
    this.cached = new Map(this.saved)
    this.cachedSize = this.savedSize
    this.settled = new Map(this.saved)
    this.settledSize = this.savedSize
    this.noteRoot()
  }

  /** Only `survivors` get saved, and the caller hears that it failed. */
  failFlush(survivors: Survivors, after: AfterFailure, pick: Pick): void {
    const writes = this.writes()
    const kept = this.keep(survivors, pick)
    this.save(kept, 0)
    this.keepAtRisk(kept.filter(({ kind }) => kind === EventKind.WRITE))
    if (after === AfterFailure.WAITING) return
    // The journal still has the file's length to write.
    this.unsaved = this.unsaved.filter(({ kind }) => kind === EventKind.RESIZE)
    for (const { sectors } of writes) {
      for (const number of sectors.keys()) this.forgotten.add(number)
    }
    for (const number of Array.from(this.forgotten)) {
      if (this.saved.get(number) === this.cached.get(number)) this.forgotten.delete(number)
    }
    // One that a flush had covered before is on the disk with the same bytes, and not lost.
    const lacking = Array.from(this.forgotten).filter((number) => !this.hasSame(number))
    for (const block of new Set(lacking.map(blockWith))) this.losses.add(block, this.shown)
  }
  /** Whether a read shows of this sector what the disk has. */
  private hasSame(sector: number): boolean {
    const [shown, there] = [this.cached, this.saved].map((from) => from.get(sector) ?? EMPTY_SECTOR)
    return Buffer.compare(shown!, there!) === 0
  }

  /**
   * What a failed flush has brought is as uncertain as the flush before it, and makes that one no safer. When no earlier flush is
   * at risk, it counts as certain. A real disk does not promise that either, so this one is a little too kind there.
   */
  private keepAtRisk(kept: readonly Unsaved[]): void {
    const last = this.recent.pop()
    if (last) this.recent.push(last.concat(kept))
    else this.settle(kept)
  }

  /** What a program reads in these blocks. */
  bytesIn(blocks: readonly number[]): readonly Uint8Array[] {
    return blocks.map(this.shown)
  }

  /** Is the one write there that is to be lost, or that is to be the only one? If not, another one takes its place. */
  has({ kind, at, what }: Survivors): boolean {
    const isOne = kind === Survival.ONLY || kind === Survival.EXCEPT
    return !isOne || at < about(this.writes(), what).length
  }

  /** The machine stops. What a program finds afterwards is what the disk has. */
  cutPower(survivors: Survivors, pick: Pick): void {
    const resizes = this.unsaved.filter(({ kind }) => kind === EventKind.RESIZE).length
    this.save(this.keep(survivors, pick), resizesKept(survivors, resizes))
    this.start()
  }

  private writes(): UnsavedWrite[] {
    return this.unsaved.filter((event) => event.kind === EventKind.WRITE)
  }

  /** What is unsaved, with only the surviving part of each write. */
  private keep(survivors: Survivors, pick: Pick): Unsaved[] {
    const { kind, at, what } = survivors
    const writes = this.writes()
    const named = what === undefined ? undefined : about(writes, what).at(-1 - at)
    let index = 0
    return this.unsaved.map((event) => {
      if (event.kind === EventKind.RESIZE) return event
      if (!named) return partOf(event, fateOf(survivors, index++, writes.length, pick), pick)
      const isKept = (event === named) === (kind === Survival.ONLY)
      return partOf(event, isKept ? Fate.KEPT : Fate.LOST, pick)
    })
  }

  private save(events: readonly Unsaved[], resizes: number): void {
    this.savedSize = bring(events, resizes, this.saved, this.savedSize)
  }
}

const blockWith = (sector: number): number => Math.floor(sector / PAGE_SECTORS)
const blockIn = (sectors: Sectors, block: number): Uint8Array =>
  Buffer.concat(
    Array.from(
      { length: PAGE_SECTORS },
      (_, index) => sectors.get(block * PAGE_SECTORS + index) ?? EMPTY_SECTOR,
    ),
  )

/**
 * Bring events to a disk in their order, and tell its new length. Lengths are journaled, so only the oldest of them count.
 * A write that arrives past a length that was lost makes the file long enough for itself.
 */
function bring(events: readonly Unsaved[], resizes: number, disk: Sectors, length: number): number {
  let size = length
  let resized = 0
  for (const event of events) {
    if (event.kind === EventKind.WRITE) {
      for (const [number, sector] of event.sectors) {
        disk.set(number, sector)
        size = Math.max(size, (number + 1) * SECTOR)
      }
      continue
    }
    if (resized++ >= resizes) continue
    dropPast(disk, event.size)
    size = event.size
  }
  return size
}

function about(writes: readonly UnsavedWrite[], what?: Aim): readonly UnsavedWrite[] {
  return what === undefined ? writes : writes.filter(({ kinds }) => kinds.includes(what))
}

function dropPast(sectors: Sectors, size: number): void {
  for (const number of Array.from(sectors.keys())) {
    if (number * SECTOR >= size) sectors.delete(number)
  }
}

function fateOf({ kind, at }: Survivors, index: number, count: number, pick: Pick): number {
  const fromNewest = count - 1 - index
  switch (kind) {
    case Survival.NONE:
      return Fate.LOST
    case Survival.ALL:
      return Fate.KEPT
    case Survival.ONLY:
      return fromNewest === at % count ? Fate.KEPT : Fate.LOST
    case Survival.EXCEPT:
      return fromNewest === at % count ? Fate.LOST : Fate.KEPT
    case Survival.FIRST:
      return index < at % (count + 1) ? Fate.KEPT : Fate.LOST
    case Survival.MIXED:
      return pick("write survives", Fate.COUNT)
  }
}

function resizesKept({ kind, lengthsLost }: Survivors, count: number): number {
  return kind === Survival.NONE ? 0 : Math.max(0, count - lengthsLost)
}

function partOf(write: UnsavedWrite, fate: number, pick: Pick): UnsavedWrite {
  if (fate === Fate.KEPT) return write
  if (fate === Fate.LOST) return { ...write, sectors: new Map() }
  const sectors = Array.from(write.sectors).filter(() => pick("sector survives", 2) === 1)
  return { ...write, sectors: new Map(sectors) }
}

import { type Directory, type DiskFile, type SiteStorage } from "../../../store/disk/disk-file.ts"
import { R } from "../../../store/disk/root.ts"
import {
  type Aim,
  AimCounts,
  type Aims,
  areContents,
  isLog,
  type Bytes,
  type Target,
  touches,
} from "./aims.ts"
import { DiskWitness } from "./checks.ts"
import { AfterFailure, type Medium, type Pick, SECTOR, type Survivors } from "./medium.ts"
import type { TurnNote } from "./trace.ts"
import { Unnamed } from "./unnamed.ts"
import { BLOCK, recordIn, ROOT_BYTES } from "./whole-roots.ts"

/** What the storage code asks of its file. */
export const IoCall = { READ: "read", WRITE: "write", RESIZE: "resize", FLUSH: "flush" } as const
export type IoCall = (typeof IoCall)[keyof typeof IoCall]

/** The `nth` call of one kind, counted from 0. A mount counts for itself. */
export interface CallPoint {
  readonly call: IoCall
  /** Count from this flush on instead, and every call but reads. */
  readonly flush?: number
  readonly nth: number
  readonly mounting: boolean
  /** Count from the first write for a commit on. What a new owner does before that depends on how old the volume is. */
  readonly inCommits?: boolean
}
/** The call of any kind that comes after so many others, counted from the begin of the turn, with its mount. */
interface Step {
  readonly step: number
}
/** The write of a root record that comes after so many others, counted from the begin of the turn. */
interface RootWrite {
  readonly root: number
}
export type IoPoint = CallPoint | Step | RootWrite | Target

/** Where a turn is. */
interface Moment extends Step, RootWrite {
  readonly mounting: boolean
  readonly call: IoCall
  readonly nth: number
  /** The same, counted from the first write for a commit on, or -1 before that. */
  readonly nthInCommits: number
  readonly flush: number
  /** Calls since that flush, and since the turn began. */
  readonly since: number
  readonly total: number
}

/** A call that writes no root record. */
const NO_ROOT = -1

function isAt(point: Exclude<IoPoint, Target>, moment: Moment): boolean {
  if ("step" in point) return point.step === moment.step
  if ("root" in point) return point.root === moment.root
  const { call, nth, flush, since, mounting } = moment
  if (point.mounting !== mounting) return false
  if (point.inCommits) return point.call === call && point.nth === moment.nthInCommits
  if (point.flush === undefined) return point.call === call && point.nth === nth
  return call !== IoCall.READ && point.flush === flush && point.nth === since
}

export const FaultKind = {
  /** The quota is used up. */
  FULL: "full",
  /** The device reports an error. */
  BROKEN: "broken",
  /** A write takes only half. */
  SHORT: "short",
  /** A write is refused for lack of room, and some of its bytes are in the file by then. */
  TORN: "torn",
  /** The open file ends in the middle of a write. */
  TORN_ENDED: "torn, ended",
  /** A write reports an error although all of it arrived. */
  LATE: "late",
  /** The open file ends before the call. The device is well, and the file can be opened again. */
  ENDED: "ended",
  /** The same, but the call has done its work. */
  ENDED_AFTER: "ended after",
  /**
   * The open file ends before the call, and what it wrote since the last flush counts as saved, but is not. Nobody can
   * say what a flush through the next open file covers.
   */
  ENDED_FORGETTING: "ended, forgetting",
  /**
   * WebKit's network process has started again. Until the Worker has been back in its event loop, the file cannot grow,
   * and that sounds like a quota. After that the open file has ended.
   */
  RESTARTED: "restarted",
} as const
export type FaultKind = (typeof FaultKind)[keyof typeof FaultKind]
const WRITES_ONLY: readonly FaultKind[] = [FaultKind.SHORT, FaultKind.TORN, FaultKind.LATE]
/** What a fault comes to at a call that it does not fit. */
function kindFor(call: IoCall, kind: FaultKind): FaultKind {
  if (kind === FaultKind.RESTARTED && call !== IoCall.RESIZE) return FaultKind.ENDED
  if (kind === FaultKind.TORN_ENDED && call !== IoCall.WRITE) return FaultKind.ENDED
  return WRITES_ONLY.includes(kind) && call !== IoCall.WRITE ? FaultKind.BROKEN : kind
}

/** After these the device is well. */
const ENDINGS: readonly FaultKind[] = [
  FaultKind.ENDED,
  FaultKind.ENDED_AFTER,
  FaultKind.ENDED_FORGETTING,
  FaultKind.TORN_ENDED,
  FaultKind.RESTARTED,
]
/** Those that come before the call has done anything. */
const ENDINGS_BEFORE: readonly (FaultKind | undefined)[] = [
  FaultKind.ENDED,
  FaultKind.ENDED_FORGETTING,
]

export interface Fault {
  readonly point: IoPoint
  readonly kind: FaultKind
  /** How many calls in a row it hits. */
  readonly times: number
  /** Of those, only the ones that touch this block, or all of them. */
  readonly block: number | null
  /** Of a torn write, so many bytes arrive. */
  readonly bytes: number
  /** For a flush that fails. */
  readonly survivors: Survivors
  readonly after: AfterFailure
}

/** The browser. Each has its own way to say that a call has failed, as measured in all three on Linux. */
export const Engine = { CHROMIUM: "chromium", FIREFOX: "firefox", WEBKIT: "webkit" } as const
export type Engine = (typeof Engine)[keyof typeof Engine]
const ENDED_NAME = "InvalidStateError"
const HELD_NAME = "NoModificationAllowedError"
const QUOTA_NAME = "QuotaExceededError"
/** Firefox says nothing when a read or a write fails, and returns this. */
const NO_COUNT = 32_631
/** The name of an error, or what is returned instead of one. */
type Answer = string | number
interface Answers {
  readonly write: Answer
  readonly read: Answer
  readonly resize: Answer
  readonly flush: Answer
}
const alike = (name: string): Answers => ({ write: name, read: name, resize: name, flush: name })
const WHEN_BROKEN: Readonly<Record<Engine, Answers>> = {
  [Engine.CHROMIUM]: alike(ENDED_NAME),
  [Engine.FIREFOX]: { ...alike("NS_ERROR_FAILURE"), write: NO_COUNT, read: NO_COUNT },
  [Engine.WEBKIT]: alike(ENDED_NAME),
}
const WHEN_FULL: Readonly<Record<Engine, Answers>> = {
  [Engine.CHROMIUM]: { ...alike(ENDED_NAME), write: QUOTA_NAME, resize: QUOTA_NAME },
  [Engine.FIREFOX]: {
    ...alike("NS_ERROR_FAILURE"),
    write: NO_COUNT,
    read: NO_COUNT,
    flush: "NS_ERROR_FILE_NO_DEVICE_SPACE",
  },
  [Engine.WEBKIT]: alike(ENDED_NAME),
}

/** The Worker, or the machine under it, is gone. Whatever the code still does has no effect. */
export class Stopped extends Error {
  override readonly name = "Stopped"
}

/** For one turn of the tab. */
export interface DevicePlan {
  /** Where it all stops. */
  readonly stop: IoPoint | null
  /** Where the tab is hidden, whatever its disk Worker is doing. */
  readonly hideAt: IoPoint | null
  /** Sectors of the write under way that the system has got when it stops. */
  readonly sectors: number
  /** So many tries to open the file fail before one succeeds, each time. */
  readonly refusals: number
  readonly faults: readonly Fault[]
  /** These calls have to come as well, or the case has missed what it is about. */
  readonly hits?: readonly Target[]
}

export interface DeviceReport {
  note(what: string): void
  sometimes(witness: string): void
  /** A part of a root record is in the file, and its write failed. */
  tore(): void
  /** A write has changed one of the two root records. */
  changedRoot(): void
  /** The disk Worker is in a write or a flush, and others go on. */
  during(): void
  beforeFlush(): void
  /** A flush has returned. */
  flushed(): void
  hidden(): void
  /** It has opened its file over and over, and has not slept in between. */
  restless(): void
  /** It writes something that this simulator has no name for. */
  unknown(what: string): void
}

/** So often a Worker may open its file again before it sleeps. */
const RESTLESS = 40
/** The volume's file, as the site's storage lists it. */
const FILE_NAME = "volume.simulated"

export function describeSurvivors({ kind, at, lengthsLost, what }: Survivors): string {
  const which = what === undefined ? "" : ` of ${what}`
  return `survivors ${kind} ${at}${which}, ${lengthsLost} lengths lost`
}

function blocksIn(at: number, length: number): readonly number[] {
  const first = Math.floor(at / BLOCK)
  const count = Math.ceil((at + length) / BLOCK) - first
  return Array.from({ length: count }, (_, index) => first + index)
}
function place(at: number, length: number): string {
  const inBlock = at % BLOCK
  const start = `block ${Math.floor(at / BLOCK)}${inBlock === 0 ? "" : `+${inBlock}`}`
  return `${length} bytes at ${start}`
}

/** The root of the site's storage, as one process of the browser gave it out. */
interface StorageRoot extends Directory {
  readonly epoch: number
}

/** A read of the mount, and whether the device gave it. */
interface MountRead extends Bytes {
  readonly isThere: boolean
}

interface Range extends Bytes {
  /** What they are, or nothing when no case asks. */
  readonly kinds: readonly Aim[]
  /** A write that brings a root record. */
  readonly isRoot?: boolean
}
const NOWHERE: Range = { at: 0, length: 0, kinds: [] }
/** The blocks that a root record can be written to, and the end of them. */
const ROOT_PLACES = [0, 1] as const
const ROOTS_END = ROOT_PLACES.length * BLOCK

const simulated = (name: string): DOMException => new DOMException("simulated", name)

const pointsOf = ({ stop, hideAt, faults, hits = [] }: DevicePlan): Set<IoPoint | null> => {
  const points = [stop, hideAt].filter((point) => point !== null)
  return new Set(
    points.concat(
      faults.map(({ point }) => point),
      hits,
    ),
  )
}

/** The site's storage with the volume's file in it, as one life of the disk Worker finds it. */
export class Device {
  /** Nothing that happens now has an effect. */
  isOver = false
  isMounting = true
  /** So often has the device refused something, or lost it, and so many of these were writes and changes of the length. */
  faults = 0
  refusedWrites = 0
  /** A flush has failed, or a read. After that a volume may have to stop writing for good. */
  isHurt = false
  /** So many flushes have returned, and whoever asked knows it. */
  flushed = 0
  /** What the tab has written after the first of them. */
  readonly unnamed = new Unnamed()
  /** So many of the faults were reads of nothing but contents. */
  private missedContents = 0
  /** All the others. */
  get otherFaults(): number {
    return this.faults - this.missedContents
  }
  /** Of each block that the last read did not bring: so many looks at just this block have failed in a row. */
  readonly unread = new Map<number, number>()
  readonly mountReads: MountRead[] = []
  /** For each of the two places of a root record, whether the device gave it when this mount asked first. */
  private readonly rootsGiven = new Map<number, boolean>()
  /** All root records that this mount has tried to write. */
  private readonly ownRoots = new Set<string>()
  /** The number of the newest root record of somebody else that this mount got only after the device had refused it, or 0. */
  newestLate = 0
  /** So often has an open file ended. */
  endings = 0
  /** The tab was hidden and has the file again. */
  hasReturned = false
  /** Calls of any kind since the turn began. */
  steps = 0
  /** Writes of a root record since then. */
  private roots = 0
  /** The last record that this tab wanted in each of the two places, and where only a part of one has arrived. */
  private readonly wantedRoots = new Map<number, string>()
  private readonly tornRoots = new Set<number>()
  /** Where something is planned for this turn that has not happened. */
  private missing: Set<IoPoint | null>
  private counts = new Map<IoCall, number>()
  /** The same since the first write for a commit. */
  private inCommits = new Map<IoCall, number>()
  private hasCommitted = false
  private total = 0
  private flushes = 0
  private sinceFlush = 0
  private aimed = new AimCounts()
  /** Calls so far when each fault first hit. */
  private hitAt = new Map<Fault, Moment>()
  /** The fault that hit the last call. */
  private fault: Fault | undefined
  /** The one open file that still works, or 0. */
  private open = 0
  private opened = 0
  private openedAwake = 0
  /** Counts the starts of the process that has the files. A root of the storage belongs to one of them. */
  private epoch = 0
  /** Tries to open the file that failed since the last one that did not. */
  private refused = 0
  /** It has started again, and the Worker has not been back in its event loop since. */
  private isCutOff = false

  constructor(
    private readonly medium: Medium,
    private readonly engine: Engine,
    private plan: DevicePlan,
    private readonly report: DeviceReport,
    private readonly pick: Pick,
    /** Only for an input that says what it wants to hit. */
    private readonly aims?: Aims,
  ) {
    this.missing = pointsOf(plan)
  }

  /** The tab comes back, and has to open its file first. */
  begin(plan: DevicePlan): void {
    this.plan = plan
    this.missing = pointsOf(plan)
    this.hasReturned = true
    this.isMounting = true
    this.steps = 0
    this.roots = 0
    this.aimed = new AimCounts()
    this.countAnew()
  }

  /** The volume is there. Calls are counted from here on. */
  mounted(): void {
    this.isMounting = false
    this.unread.clear()
    const { hitAt, counts } = this
    this.countAnew()
    // A block that the device does not give can stay so for longer than the mount takes.
    for (const [fault, moment] of hitAt) {
      if (fault.block === null) continue
      const nth = moment.nth - (counts.get(moment.call) ?? 0)
      this.hitAt.set(fault, { ...moment, nth })
    }
  }
  private countAnew(): void {
    this.counts = new Map()
    this.inCommits = new Map()
    this.hasCommitted = false
    this.hitAt = new Map()
    this.total = 0
    this.flushes = 0
    this.sinceFlush = 0
  }
  /** What a test wants to know when the turn is over. */
  get turnNote(): Omit<TurnNote, "pauses"> {
    const { steps, roots, missing } = this
    return { steps, writes: this.counts.get(IoCall.WRITE) ?? 0, roots, missed: missing.size }
  }
  slept(): void {
    this.openedAwake = 0
  }
  /** The places of root records that the device has not given when the mount asked first. By that it decides which commit is the last. */
  get recordsUnread(): ReadonlySet<number> {
    return new Set(ROOT_PLACES.filter((block) => this.rootsGiven.get(block) === false))
  }

  get storage(): SiteStorage {
    return {
      getDirectory: () => Promise.resolve(this.root()),
      // As a browser that does not say how much room there is. No check here looks at that number.
      estimate: () => Promise.resolve({}),
    }
  }

  /** Whoever asks for this goes back to its event loop. */
  private root(): StorageRoot {
    if (this.isCutOff) this.open = 0
    this.isCutOff = false
    const { epoch } = this
    return {
      epoch,
      isSameEntry: async (other) => {
        // Measured in WebKit: a root from before the restart fails every time, it does not say that the other is another.
        if (this.epoch !== epoch) throw simulated(ENDED_NAME)
        return (other as StorageRoot).epoch === epoch
      },
      async *keys() {
        yield FILE_NAME
      },
      getFileHandle: () =>
        Promise.resolve({ createSyncAccessHandle: async () => this.tryToOpen() }),
      removeEntry: () => Promise.reject(new Error("nobody deletes the volume in a simulation")),
    }
  }

  /** Whoever had the file a moment ago may still hold it, or the browser's process for files is not there yet. */
  private tryToOpen(): DiskFile {
    if (this.refused >= this.plan.refusals) {
      this.refused = 0
      return this.newHandle()
    }
    this.refused += 1
    throw simulated(this.engine === Engine.WEBKIT ? ENDED_NAME : HELD_NAME)
  }

  private newHandle(): DiskFile {
    const own = ++this.opened
    this.open = own
    if (own > 1 && !this.isOver) this.report.note("opened again")
    if (++this.openedAwake > RESTLESS && !this.isOver) {
      this.report.restless()
      this.isOver = true
    }
    const check = (): void => {
      if (this.isOver) throw new Stopped()
      if (this.open !== own) throw simulated(ENDED_NAME)
    }
    return {
      read: (into, { at }) => {
        check()
        return this.read(into, at)
      },
      write: (from, { at }) => {
        check()
        return this.write(from, at)
      },
      flush: () => {
        check()
        this.flush()
      },
      getSize: () => {
        check()
        return this.medium.size
      },
      truncate: (size) => {
        check()
        this.truncate(size)
      },
      close: () => {
        if (this.open === own) this.open = 0
      },
    }
  }

  private end(): never {
    this.open = 0
    this.unnamed.forgot()
    if (this.fault?.kind === FaultKind.ENDED_FORGETTING) {
      this.medium.failFlush(this.fault.survivors, AfterFailure.FORGOTTEN, this.pick)
    }
    if (this.engine === Engine.WEBKIT) this.epoch += 1
    throw simulated(ENDED_NAME)
  }
  /** The device has refused a call: throw what the browser throws, or return what it returns. */
  private refuse(call: IoCall, fault: FaultKind): number {
    const answers = fault === FaultKind.FULL ? WHEN_FULL : WHEN_BROKEN
    const answer = answers[this.engine][call]
    if (typeof answer === "number") return answer
    throw simulated(answer)
  }

  private read(into: Uint8Array, at: number): number {
    const kinds = this.aims?.ofRead(into.length, at) ?? []
    const fault = this.fateOf(IoCall.READ, { at, length: into.length, kinds })
    if (this.isMounting) this.mountReads.push({ at, length: into.length, isThere: !fault })
    const roots = at < ROOTS_END ? blocksIn(at, Math.min(into.length, ROOTS_END - at)) : []
    for (const block of roots) if (!this.rootsGiven.has(block)) this.rootsGiven.set(block, !fault)
    if (fault && ENDINGS.includes(fault)) this.end()
    if (fault) {
      this.missed(into.length, at)
      return this.refuse(IoCall.READ, fault)
    }
    if (this.unread.size > 0)
      for (const block of blocksIn(at, into.length)) this.unread.delete(block)
    for (const block of roots) if (!this.rootsGiven.get(block)) this.gaveLate(block)
    return this.medium.read(into, at)
  }
  /** A mount decides by its first look which record it goes by. So this one can be news to it. */
  private gaveLate(block: number): void {
    const record = this.recordAt(block)
    if (this.ownRoots.has(record.join(" ")) || !this.medium.isWholeRecord(record)) return
    const number = new Int32Array(record.buffer)[R.GENERATION]!
    this.newestLate = Math.max(this.newestLate, number)
  }
  private missed(length: number, at: number): void {
    const there = new Uint8Array(length)
    this.medium.read(there, at)
    if (areContents(there)) this.missedContents += 1
    const blocks = blocksIn(at, length)
    const looks = blocks.length === 1 ? 1 : 0
    for (const block of blocks) this.unread.set(block, (this.unread.get(block) ?? 0) + looks)
  }

  private write(from: Uint8Array, at: number): number {
    const kinds = this.kindsOf(from, at)
    const record = recordIn(from, at)
    const range = { at, length: from.length, kinds, isRoot: record !== undefined }
    if (record) this.wantRoot(record, at)
    this.report.during()
    const fault = this.fateOf(IoCall.WRITE, range, () => {
      const got = from.subarray(0, this.plan.sectors * SECTOR)
      this.put(got, at, kinds)
      this.report.note(`stopped in a write of ${place(at, from.length)}, ${got.length} arrived`)
    })
    if (ENDINGS_BEFORE.includes(fault)) this.end()
    if (fault === FaultKind.FULL || fault === FaultKind.BROKEN) {
      return this.refuse(IoCall.WRITE, fault)
    }
    if (fault === FaultKind.TORN || fault === FaultKind.TORN_ENDED)
      return this.tear(from, range, fault)
    const length = fault === FaultKind.SHORT ? from.length >> 1 : from.length
    this.put(from.subarray(0, length), at, kinds)
    this.report.note(`write ${place(at, length)}`)
    if (fault === FaultKind.SHORT && record && length < ROOT_BYTES) this.report.tore()
    if (fault === FaultKind.ENDED_AFTER) this.end()
    if (fault === FaultKind.LATE) return this.refuse(IoCall.WRITE, fault)
    return length
  }

  private wantRoot(record: Uint8Array, at: number): void {
    this.medium.wantRoot(record)
    this.ownRoots.add(record.join(" "))
    this.wantedRoots.set(Math.floor(at / BLOCK), record.join(" "))
  }
  /** A case that says what it wants to hit has to know everything that comes, or a miss would look like a hit. */
  private kindsOf(from: Uint8Array, at: number): readonly Aim[] {
    if (!this.aims) return []
    const kinds = this.aims.ofWrite(from, at)
    if (kinds) return kinds
    this.isOver = true
    this.report.unknown(place(at, from.length))
    throw new Stopped()
  }
  private put(bytes: Uint8Array, at: number, kinds: readonly Aim[]): void {
    const before = this.rootAt(at)
    if (this.flushed > 0) this.unnamed.wrote(blocksIn(at, bytes.length))
    if (isLog(bytes)) this.unnamed.logged(bytes, at, this.isThere(bytes, at))
    this.medium.write(bytes, at, kinds)
    this.aimed.wrote(kinds)
    const now = this.rootAt(at)
    if (now === before) return
    this.report.changedRoot()
    const block = Math.floor(at / BLOCK)
    if (now === this.wantedRoots.get(block)) this.tornRoots.delete(block)
    else this.tornRoots.add(block)
  }
  private isThere(bytes: Uint8Array, at: number): boolean {
    const there = new Uint8Array(bytes.length)
    this.medium.read(there, at)
    return Buffer.compare(there, bytes) === 0
  }
  /**
   * A write of this tab has changed a root record, and not all of it has arrived. What is there now can still be a whole one:
   * on a piece of a newer record, a piece can make the old one again.
   */
  get hasTornRoot(): boolean {
    return this.tornRoots.size > 0
  }
  /** The record in the place that a write at `at` goes to, or nothing when it goes elsewhere. */
  private rootAt(at: number): string {
    return at < ROOTS_END ? this.recordAt(Math.floor(at / BLOCK)).join(" ") : ""
  }
  private recordAt(block: number): Uint8Array {
    const record = new Uint8Array(ROOT_BYTES)
    this.medium.read(record, block * BLOCK)
    return record
  }

  private tear(from: Uint8Array, range: Range, fault: FaultKind): number {
    const { at, length, kinds } = range
    const got = from.subarray(0, this.fault!.bytes)
    this.put(got, at, kinds)
    this.report.note(`write ${place(at, length)}, ${got.length} arrive`)
    if (range.isRoot) this.report.tore()
    if (fault === FaultKind.TORN_ENDED) this.end()
    return this.refuse(IoCall.WRITE, FaultKind.FULL)
  }

  private flush(): void {
    this.report.during()
    this.report.beforeFlush()
    const fault = this.fateOf(IoCall.FLUSH, { at: 0, length: 0, kinds: this.aimed.flushed() })
    if (ENDINGS_BEFORE.includes(fault)) this.end()
    if (!fault || fault === FaultKind.ENDED_AFTER) {
      this.medium.flush()
      this.report.note("flush")
      if (fault) this.end()
      this.flushed += 1
      this.unnamed.flushed()
      this.report.flushed()
      return
    }
    const { survivors, after } = this.fault!
    this.medium.failFlush(survivors, after, this.pick)
    if (after === AfterFailure.FORGOTTEN) this.unnamed.forgot()
    this.report.sometimes(DiskWitness.FLUSH_FAILED)
    this.report.note(`flush fails, ${describeSurvivors(survivors)}, rest ${after}`)
    this.refuse(IoCall.FLUSH, fault)
  }

  private truncate(size: number): void {
    const fault = this.fateOf(IoCall.RESIZE, NOWHERE)
    if (ENDINGS_BEFORE.includes(fault)) this.end()
    if (fault === FaultKind.RESTARTED) this.cutOff()
    if (this.isCutOff && size > this.medium.size) throw simulated(QUOTA_NAME)
    if (fault && !ENDINGS.includes(fault)) this.refuse(IoCall.RESIZE, fault)
    this.medium.resize(size)
    this.report.note(`resize to ${size / BLOCK} blocks`)
    if (fault === FaultKind.ENDED_AFTER) this.end()
  }
  private cutOff(): void {
    this.epoch += 1
    this.isCutOff = true
  }

  /** Count a call, and stop here or answer with the fault that hits it. */
  private fateOf(
    call: IoCall,
    range: Range,
    stopping: () => void = () => {},
  ): FaultKind | undefined {
    const moment = this.count(call, range)
    const { stop, hideAt, faults, hits = [] } = this.plan
    for (const target of hits) {
      if (this.isAt(target, moment)) this.missing.delete(target)
    }
    if (this.isAt(stop, moment)) {
      this.missing.delete(stop)
      stopping()
      this.report.note(`stopped at ${call} ${moment.nth}`)
      if (this.isMounting) this.report.sometimes(DiskWitness.STOPPED_MOUNTING)
      this.isOver = true
      throw new Stopped()
    }
    if (this.isAt(hideAt, moment)) {
      this.missing.delete(hideAt)
      this.report.hidden()
    }
    for (const fault of faults) {
      if (this.hitAt.has(fault) || !this.isAt(fault.point, moment)) continue
      this.missing.delete(fault.point)
      this.hitAt.set(fault, moment)
    }
    this.fault = faults.find(
      (fault) => this.lasts(fault, moment) && (fault.block === null || touches(range, fault.block)),
    )
    if (!this.fault) return undefined
    const kind = kindFor(call, this.fault.kind)
    if (ENDINGS.includes(kind)) this.endings += 1
    else this.failed(call)
    this.report.note(`${call} ${moment.nth} is ${kind}`)
    return kind
  }

  private isAt(point: IoPoint | null, moment: Moment): boolean {
    if (point === null) return false
    return "what" in point ? this.aimed.isAt(point) : isAt(point, moment)
  }
  private failed(call: IoCall): void {
    this.faults += 1
    if (call === IoCall.FLUSH || call === IoCall.READ) this.isHurt = true
    else this.refusedWrites += 1
  }

  /** Whether a fault hits this call too. It counts calls as its point does. */
  private lasts(fault: Fault, moment: Moment): boolean {
    const { call, nth, total, step, root } = moment
    const first = this.hitAt.get(fault)
    if (!first) return false
    if ("step" in fault.point) return step < first.step + fault.times
    // The ones after a root record are the next root records, and not what is written between them.
    const isOfRecord = "root" in fault.point || ("what" in fault.point && first.root !== NO_ROOT)
    if (isOfRecord) return root !== NO_ROOT && root < first.root + fault.times
    if (!("what" in fault.point) && fault.point.inCommits)
      return call === first.call && moment.nthInCommits < first.nthInCommits + fault.times
    if ("what" in fault.point || fault.point.flush === undefined)
      return call === first.call && nth < first.nth + fault.times
    return call !== IoCall.READ && total < first.total + fault.times
  }

  private count(call: IoCall, range: Range): Moment {
    const isRootWrite = range.isRoot === true
    const nth = this.counts.get(call) ?? 0
    this.counts.set(call, nth + 1)
    const { flushes: flush, sinceFlush: since, total, isMounting: mounting } = this
    const root = isRootWrite ? this.roots++ : NO_ROOT
    // The first flush proves the last commit. After that, all but root records is for a new one.
    this.hasCommitted ||= call === IoCall.WRITE && !isRootWrite && flush > 0
    const nthInCommits = this.hasCommitted ? (this.inCommits.get(call) ?? 0) : -1
    this.inCommits.set(call, nthInCommits + 1)
    const step = this.steps++
    this.aimed.count(call, range.kinds, range)
    const moment = { call, nth, nthInCommits, flush, since, total, mounting, root, step }
    if (call === IoCall.READ) return moment
    this.sinceFlush += 1
    this.total += 1
    if (call !== IoCall.FLUSH) return moment
    this.flushes += 1
    this.sinceFlush = 0
    return moment
  }
}

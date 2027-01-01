import type { Past, Volume } from "./tab.ts"
import type { Facts } from "./volume-program.ts"
import {
  DIR_MODE,
  FILE_MODE,
  KEPT,
  type Model,
  needsKept,
  type Op,
  OpKind,
  parentOf,
} from "./model.ts"

export interface Interruption {
  readonly interrupted: OpKind
  readonly before: number
  readonly wanted: number
  readonly left: number
}

export interface WriterReport {
  /** Nothing that happens now reaches a program any more. */
  isOver(): boolean
  /** What the clock says, in ms since 1970. No call takes any of its time. */
  now(): number
  /** So many faults the disk has had. */
  faults(): number
  /** So many flushes have returned. */
  flushes(): number
  note(what: string | Interruption): void
  /** A call changed something. */
  changed(): void
  /** A call that had to succeed did not. It began after so many faults. */
  failed(what: string, since: number): void
  /** A call says nothing of an error, and what it read or left is wrong. */
  misread(what: string): void
  /** A number or a time that the volume gave a file breaks a promise. */
  misgiven(what: string): void
  /** An `fsync` answered 0, or an error. */
  saved(): void
  notSaved(result: number): void
}

const NOTHING_CHANGED = 0
/** Calls with a second path. */
const NAMES_TWO: readonly OpKind[] = [OpKind.RENAME, OpKind.LINK]
/** As on Linux, where the longest path has 4,096 bytes with the 0 behind it. */
const LONGEST_TARGET = 4095
/** Stamps from here on belong to writes that nobody repeats. */
const UNIQUE = 1_000

/** Bytes that no other write has: a block that comes back from an older one shows itself. */
function stamped(length: number, stamp: number): Uint8Array {
  const words = new Uint32Array(Math.ceil(length / 4))
  for (let i = 0; i < words.length; i++) words[i] = Math.imul(stamp, 0x01000193) ^ i
  return new Uint8Array(words.buffer, 0, length)
}

function describe({ kind, path, to, at, length, ms, busy, isCutOff }: Op): string {
  const during = (busy ? "meanwhile " : "") + (isCutOff ? "begin to " : "")
  switch (kind) {
    case OpKind.WRITE:
    case OpKind.READ:
      return `${during}${kind} ${path}, ${length} bytes at ${at}`
    case OpKind.BRING:
    case OpKind.INSTALL:
    case OpKind.PEND:
      return `${during}${kind} ${path}, ${length} bytes`
    case OpKind.TRUNCATE:
      return `${during}${kind} ${path} to ${length}`
    case OpKind.LINK:
    case OpKind.RENAME:
      return `${during}${kind} ${path} to ${to}`
    case OpKind.REST:
      return `${during}${kind} ${ms} ms`
    case OpKind.SYNC:
    case OpKind.FORGET_LOSS:
      return `${during}${kind}`
    case OpKind.UNLINK:
    case OpKind.SYMLINK:
    case OpKind.MKDIR:
    case OpKind.RMDIR:
    case OpKind.CHMOD:
    case OpKind.EMPTY:
    case OpKind.ARRIVE:
    case OpKind.KEEP:
      return `${during}${kind} ${path}`
  }
}

/** Bytes that a call has read or written, and which ones it writes. */
interface Underway {
  readonly done: number
  readonly stamp?: number
  /** So many faults the disk had before it. */
  readonly since?: number
}
const NOT_BEGUN: Underway = { done: 0 }

/** The programs on the volume. They make one call after the other, and note what each has changed. */
export class Writer {
  /** Requests handled so far. */
  done = 0
  /** So many of them came before an `fsync` that answered 0. */
  saved = 0
  /** True inside a call, when the volume may write by itself. */
  isCalling = false
  /** The handle of the file that stays open. */
  private kept: number | undefined
  /** How far the call has come that waits, or the next one. */
  private underway = NOT_BEGUN

  constructor(
    private readonly volume: Volume,
    private readonly past: Past,
    private readonly report: WriterReport,
  ) {}

  /** Make the next request. Returns the milliseconds it took. */
  step(op: Op): number {
    this.done += 1
    const took = this.request(op)
    // The same call goes on when the page is there.
    if (this.volume.waitsForPage) this.done -= 1
    else this.underway = NOT_BEGUN
    return took
  }

  /** Make a request that need not be the next one, while that one may be under way. */
  make(op: Op): number {
    const { underway } = this
    this.underway = NOT_BEGUN
    const took = this.request(op)
    this.underway = underway
    return took
  }

  private request(op: Op): number {
    const { past } = this
    const model = past.stateAt(past.latest)
    if (!model.allows(op) || !this.canMake(op)) return NOTHING_CHANGED
    if (op.kind === OpKind.REST) return op.ms
    this.report.note(describe(op))
    this.underway = { ...this.underway, since: this.since }
    this.isCalling = true
    try {
      this.call(op)
    } finally {
      this.isCalling = false
    }
    return 1
  }

  private canMake(op: Op): boolean {
    return !needsKept(op) || this.kept !== undefined
  }

  private get since(): number {
    return this.underway.since ?? this.report.faults()
  }

  private call(op: Op): void {
    const { volume } = this
    const { kind, path, to, length, fill } = op
    const target = `${path}-${this.past.latest}`.padEnd(Math.min(length, LONGEST_TARGET), "-")
    switch (kind) {
      case OpKind.SYNC:
        this.sync()
        return
      case OpKind.FORGET_LOSS:
        volume.forgetLoss()
        this.past.gapAt = undefined
        return
      case OpKind.WRITE:
        this.withContents(op, (handle) => {
          this.write(op, handle)
        })
        return
      case OpKind.INSTALL:
      case OpKind.PEND:
        this.tell(op, fill || UNIQUE + this.past.latest)
        return
      case OpKind.BRING:
        this.withFile(path, (handle) => {
          this.bring(op, handle)
        })
        return
      case OpKind.ARRIVE:
        this.withContents(op, () => {})
        return
      case OpKind.EMPTY:
        this.empty(op)
        return
      case OpKind.TRUNCATE:
        this.withContents(op, (handle) => {
          const result = this.mayEnd(op, length, () => volume.truncate(handle, length))
          if (result !== undefined) this.changed(op, result, (model) => model.resized(path, length))
        })
        return
      case OpKind.READ:
        this.withContents(op, (handle) => {
          this.read(op, handle)
        })
        return
      case OpKind.KEEP:
        this.keep(path)
        return
      case OpKind.RENAME:
        this.changed(op, volume.rename(path, to), (model) => model.renamed(path, to))
        return
      case OpKind.UNLINK:
        this.changed(op, volume.unlink(path), (model) => model.removed(path))
        return
      case OpKind.LINK:
        this.changed(op, volume.link(path, to), (model) => model.linked(path, to))
        return
      case OpKind.SYMLINK:
        this.changed(op, volume.symlink(target, path), (model) => model.madeLink(path, target))
        return
      case OpKind.MKDIR:
        this.changed(op, volume.mkdir(path, DIR_MODE), (model) => model.madeDirectory(path))
        return
      case OpKind.RMDIR:
        this.changed(op, volume.rmdir(path), (model) => model.removed(path))
        return
      case OpKind.CHMOD: {
        const mode = 0o600 + (this.past.latest % 0o77)
        this.changed(op, volume.chmod(path, mode), (model) => model.changedMode(path, mode))
        return
      }
      // The disk Worker sleeps, and nobody asks for anything.
      case OpKind.REST:
        return
    }
  }

  /** A long write goes in several calls. One that has to wait goes on after those that are done, as a program would. */
  private write(op: Op, handle: number): void {
    const most = this.volume.longestChange
    const { stamp = op.fill || UNIQUE + this.past.latest } = this.underway
    const bytes = stamped(op.length, stamp)
    if (bytes.length === 0) {
      this.writeNothing(op, handle)
      return
    }
    let { done } = this.underway
    while (done < bytes.length) {
      this.underway = { ...this.underway, done, stamp }
      const part = bytes.subarray(done, done + most)
      const at = op.at + done
      const wrote = this.volume.write(handle, part, at)
      // The page may have used its smaller staging area. A successful short write leaves the rest of the request to us.
      if (!Number.isInteger(wrote) || wrote === 0 || wrote > part.length)
        throw new Error(`write of ${part.length} bytes answered ${wrote}`)
      const apply = (model: Model) => model.wrote(op.path, part.subarray(0, wrote), at)
      if (!this.changed(op, wrote, apply)) return
      done += wrote
    }
  }

  /** As POSIX has it, this changes no file, not even its times. */
  private writeNothing(op: Op, handle: number): void {
    const { past, volume } = this
    const wrote = volume.write(handle, new Uint8Array(0), op.at)
    if (wrote > 0) throw new Error(`write of no bytes answered ${wrote}`)
    if (wrote < 0) this.refused(describe(op), wrote)
    this.leftAlone(op.path)
  }
  /** A call was right to change nothing. */
  private leftAlone(path: string): void {
    if (!this.report.isOver()) this.ask(this.next(), [path])
  }

  /** Read up to the end of what is asked for. What was read before a wait counts, as it does for a program. */
  private read(op: Op, handle: number): void {
    const { past, volume } = this
    for (;;) {
      const { done } = this.underway
      const from = op.at + done
      const found = volume.read(handle, from, op.length === 0 ? Infinity : op.length - done)
      if (typeof found === "number") {
        this.refused(describe(op), found)
        return
      }
      const expected = past
        .stateAt(past.latest)
        .bytesOf(op.path)
        .subarray(from, op.length === 0 ? undefined : op.at + op.length)
      // A read can end early, but not before its first byte.
      const isRight = Buffer.compare(found, expected.subarray(0, found.length)) === 0
      if (!isRight || (found.length === 0 && expected.length > 0))
        this.report.misread(`${describe(op)}: other bytes`)
      if (found.length === 0) this.leftAlone(op.path)
      if (found.length === 0 || !isRight) return
      this.underway = { ...this.underway, done: done + found.length }
    }
  }

  /** Whoever wants the contents of a file brings them first, unless nothing will be left of them. */
  private withContents(op: Op, use: (handle: number) => void): void {
    const isGone = op.kind === OpKind.TRUNCATE && op.length === 0
    this.withFile(op.path, (handle) => {
      if (isGone || this.arrive(op, handle)) use(handle)
    })
  }
  /** False when that needs another try. */
  private arrive(op: Op, handle: number): boolean {
    const model = this.past.stateAt(this.past.latest)
    if (!model.isElsewhere(op.path)) return true
    const result = this.volume.fill(handle, model.bytesOf(op.path))
    // The first steps may be done.
    if (result < 0) this.add((next) => next.broughtSome(), op.path)
    return this.changed(op, result, (next) => next.arrived(op.path))
  }
  /** Bring what comes before the last step of what is asked for. */
  private bring(op: Op, handle: number): void {
    const bytes = this.past.stateAt(this.past.latest).bytesOf(op.path)
    if (bytes.length === 0) return
    const result = this.volume.fill(
      handle,
      bytes.subarray(0, Math.min(op.length, bytes.length - 1)),
    )
    this.add((model) => model.broughtSome(), op.path)
    if (!this.volume.isPart(result)) this.refused(describe(op), result)
  }
  /** Say what the contents of a file are. */
  private tell(op: Op, stamp: number): void {
    const { past, volume } = this
    const { kind, path, length } = op
    const model = past.stateAt(past.latest)
    const bytes = stamped(length, stamp)
    const hash = volume.hashOf(stamp)
    if (kind === OpKind.PEND) {
      this.changed(op, volume.pend(path, stamp, length), (next) =>
        next.announced(path, bytes, hash),
      )
      return
    }
    const result = this.mayEnd(
      op,
      length,
      () => volume.install(path, stamp, length),
      // The first change makes the file the new one. Only its old pages are not all gone.
      (next) => next.installed(path, bytes, hash),
    )
    if (result === undefined) return
    if (model.installs(path)) this.changed(op, result, (next) => next.installed(path, bytes, hash))
    else if (result < 0) this.refused(describe(op), result)
    else this.leftAlone(path)
    // Without room for what it says of the new contents it gives up, and has taken its time by then.
    if (result < 0) past.stateAt(past.latest).takesTime(this.report.now())
  }

  /** The answer of a call that takes contents away. Without one, whoever made it was ended after the first step, and `leave` says what is there then. */
  private mayEnd(
    op: Op,
    wanted: number,
    call: () => number,
    leave = (model: Model, left: number) => model.resized(op.path, left),
  ): number | undefined {
    if (!op.isCutOff || op.path === KEPT) return call()
    const { past, volume } = this
    const old = past.stateAt(past.latest).bytesOf(op.path).length
    const result = volume.begin(call)
    if (result !== undefined) return result
    const left = volume.sizeOf(op.path)
    this.report.note({ interrupted: op.kind, before: old, wanted: op.length, left })
    const most = op.kind === OpKind.INSTALL ? wanted : old
    if (left < wanted || left > most)
      this.report.misread(`${describe(op)}: ${left} bytes are left of ${old}`)
    // What is left of an emptied file is there, even when its contents have not all arrived.
    this.add((model) => leave(model, left), op.path)
    return undefined
  }

  private empty(op: Op): void {
    const { volume } = this
    const { path } = op
    const handle = this.mayEnd(op, 0, () => volume.openEmptied(path, FILE_MODE))
    if (handle === undefined) return
    if (handle < 0) {
      this.refused(`empty ${path}`, handle)
      return
    }
    this.emptied(path)
    volume.close(handle)
  }
  private emptied(path: string): void {
    const { past } = this
    const model = past.stateAt(past.latest)
    if (!model.has(path)) this.add((next) => next.created(path), path)
    // One that was empty has new times too, as on Linux.
    else this.add((next) => next.resized(path, 0), path)
  }

  private keep(path: string): void {
    const { past, volume, kept } = this
    if (kept !== undefined) {
      past.stateAt(past.latest).closesKept(this.report.now())
      volume.close(kept)
    }
    const handle = volume.open(path, FILE_MODE)
    this.kept = handle < 0 ? undefined : handle
    if (handle < 0) this.refused(`open ${path}`, handle)
    else this.add((model) => model.keptOpen(path))
  }

  private withFile(path: string, use: (handle: number) => void): void {
    const { past, volume } = this
    if (path === KEPT) {
      use(this.kept!)
      return
    }
    const handle = volume.open(path, FILE_MODE)
    if (handle < 0) {
      this.refused(`open ${path}`, handle)
      return
    }
    if (!past.stateAt(past.latest).has(path)) this.add((model) => model.created(path), path)
    use(handle)
    volume.close(handle)
  }

  /** Note what a finished call changed, or that it failed, and say which. A call that failed changed nothing. */
  private changed(op: Op, result: number, change: (model: Model) => void): boolean {
    if (result < 0) this.refused(describe(op), result)
    else this.add(change, op.path, ...(NAMES_TWO.includes(op.kind) ? [op.to] : []))
    return result >= 0
  }

  /** What is there now, for the next call to change. */
  private next(): Model {
    const { past } = this
    return past.stateAt(past.latest).copy(this.report.now(), past.isMounted)
  }
  /** `paths` are those of the call. */
  private add(change: (model: Model) => void, ...paths: readonly string[]): void {
    const { past } = this
    if (this.report.isOver()) return
    const model = this.next()
    change(model)
    this.ask(model, paths)
    past.add(model.picture(), model)
    this.report.changed()
  }
  /**
   * Ask for the times of everything that the call has changed, and of what it must have left alone: what it was for, with the
   * directories, and the file that is kept open.
   */
  private ask(model: Model, paths: readonly string[]): void {
    const { volume, kept } = this
    const given = paths.filter((path) => path !== KEPT)
    const found = new Set(given.concat(given.map(parentOf)).filter((path) => model.has(path)))
    for (const path of new Set(model.touchedPaths()).union(found))
      this.learn(model, path, this.factsOf(model, path, found.has(path)))
    if (kept !== undefined) this.learn(model, KEPT, volume.factsOfOpen(kept))
  }
  /**
   * The call has just `found` its own paths. Another name of a file that it has changed may be only on the disk by now, and then a
   * question by that one would have to wait. The row of the file is in memory.
   */
  private factsOf(model: Model, path: string, found: boolean): Facts | undefined {
    const { volume } = this
    const number = model.fileNumberOf(path)
    return found || number === undefined ? volume.factsOf(path || "/") : volume.factsOfFile(number)
  }
  private learn(model: Model, path: string, facts: Facts | undefined): void {
    const wrong = facts ? model.learn(path, facts) : `${path || "/"} is there, and has no times`
    if (wrong) this.report.misgiven(wrong)
  }

  private refused(what: string, result: number, since = this.since): void {
    if (this.report.isOver()) return
    this.report.note(`${what}: errno ${-result}`)
    if (!this.volume.mayRefuse(result)) this.report.failed(`${what}: errno ${-result}`, since)
  }

  /** An open file without a name is saved too, unless it was closed while the disk Worker wrote. */
  private savedOpen(version: number): void {
    const { past, kept } = this
    const saved = past.stateAt(version)
    if (kept === undefined || !past.stateAt(past.latest).keepsSameAs(saved)) return
    for (const { state } of past.upTo(past.latest).slice(version)) state.savedOpen(saved)
  }
  private sync(): void {
    const { latest } = this.past
    const { done, since } = this
    this.volume.sync((result) => {
      if (this.report.isOver()) return
      if (result < 0) {
        this.refused("sync", result, since)
        this.report.notSaved(result)
        return
      }
      this.report.note(`sync of state ${latest} answers 0`)
      this.past.confirm(latest, { flush: this.report.flushes(), group: this.volume.group })
      this.past.stateAt(latest).keepNumbers(this.past.stateAt(this.past.latest))
      this.savedOpen(latest)
      this.saved = Math.max(this.saved, done)
      this.report.saved()
    })
  }
}

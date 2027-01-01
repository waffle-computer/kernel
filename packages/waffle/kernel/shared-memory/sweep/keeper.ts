import { EAGAIN, EBUSY, EINVAL, EIO } from "../../../core/control/errno.ts"
import { Answer, type RustCore } from "../../core.ts"
import { LockTaken } from "../../tables/lock.ts"
import { Busy, MappingCalls, Pages, PartState } from "../calls.ts"
import { PageProgress, type PageResult, PageTransfer } from "../pages/transfer.ts"
import type { Needs } from "./needs.ts"
import { Rescue } from "./rescue.ts"
import type { PartRows } from "../../tables/part-rows.ts"
import { pause } from "../delivery/mail.ts"
import type { PartWait, Steps } from "./steps.ts"

const RETIRED = 1
/** A buffer that was asked for so often and is not there does not come. */
const BUFFER_TRIES = 3

/** A buffer of this Worker or of the page, as the delivery has it. */
export interface Homes {
  get(part: number): SharedArrayBuffer | undefined
  request(part: number): Promise<number>
  leaving(part: number): void
}

export interface Owner<T> {
  /** Nothing for a moment, while the page itself has the lock. */
  core(): RustCore | undefined
  readonly rows: PartRows
  readonly homes: Homes
  needs(core: RustCore): Needs<T>
  /** The disk Worker saves the last bytes of files that have a disk, and everybody else those of the others. */
  readonly isDisk: boolean
  /** Others have a turn between two stretches of a long save. */
  readonly givesTurns?: boolean
  /** Only the page may give bytes up, once the disk is gone that had their pages. It hears how many pages those are. */
  onLost?(part: number, pages: number): void
}

/** One part, and whose calls are about it. */
interface Subject {
  readonly core: RustCore
  readonly calls: MappingCalls
  readonly caller: number
  readonly part: number
}
type Row = ReturnType<MappingCalls["part"]>
type Waiting<T> = Steps<T, PartWait>

/**
 * Saves what is in a part's buffer to its file's pages, and lets the part go once nobody maps it.
 *
 * In each wait somebody else can let the part go, and then its number can belong to a part of another file. So after a wait nothing counts
 * that was read before it: each step asks the table what is there now. A new part that nobody maps may be saved and let go like the first
 * one, and one that is mapped is left alone. What a step brings along from before the wait is for one buffer, and each part has its own:
 * the place in a pass, what a rescue has given up, and why a page did not come.
 */
export class PartKeeper<T> {
  constructor(private readonly owner: Owner<T>) {}

  /**
   * All that the part has when this begins. What comes later stays for the next save. 0, or a negative errno. A part that is not full, or
   * that has gone, has nothing to save. Without `caller` it is for no process.
   */
  *save(part: number, caller?: number): Waiting<number> {
    const subject = yield* this.subject(part, caller)
    while (yield* this.dirty(subject)) {
      if (yield* this.lacksHome(part)) return (yield* this.dirty(subject)) ? -EIO : Answer.DONE
      const buffer = this.owner.homes.get(part)
      const errno = buffer ? yield* this.pass(subject, buffer) : -EAGAIN
      if (errno !== -EAGAIN) return errno
    }
    return Answer.DONE
  }

  /** 0 when the part has gone, somebody still uses it, or the disk Worker saves it. Else a negative errno, and the part stays. */
  *retire(part: number): Waiting<number> {
    const subject = yield* this.subject(part)
    let given: Rescue | undefined
    for (;;) {
      const answer = yield* this.letGo(subject, given)
      if (answer === RETIRED) return this.left(part, given)
      // Whoever uses it still has the bytes in the buffer, and the last one that stops asks for the next sweep.
      if (answer !== Answer.DONE || this.owner.rows.isInUse(part)) return answer
      if (!(yield* this.isOurs(subject))) return answer
      const errno = yield* this.save(part)
      given = this.mayGiveUp(errno) ? yield* this.rescue(subject) : undefined
      if (errno !== Answer.DONE && !given) return errno
    }
  }

  private left(part: number, given: Rescue | undefined): number {
    const lost = this.lostFrom(part, given)
    this.owner.homes.leaving(part)
    if (lost > 0) this.owner.onLost?.(part, lost)
    return Answer.DONE
  }

  /** 1 when it is leaving, or 0 when it is mapped, waited on, dirty or gone. Else a negative errno. */
  private *letGo(subject: Subject, given: Rescue | undefined): Waiting<number> {
    const { core, part } = subject
    for (;;) {
      const free = yield* this.letGoEmpty(subject)
      if (free !== -EBUSY) return free
      const held = this.whileBusy(subject, given)
      if (typeof held === "object") yield held
      else if (held === Answer.BUSY) yield* lockWait(core)
      else if (held !== -EAGAIN) return held
      else if (yield* this.lacksHome(part)) return -EIO
    }
  }

  /** The same for a part without bytes, which needs no Busy. -EBUSY for any other. */
  private *letGoEmpty({ core, calls, caller, part }: Subject): Waiting<number> {
    const retire = (): number => calls.call("mapping_retire", caller, part, false)
    const answer = yield* unlocked(core, retire)
    // The kernel says so when no part has this number, but also when a call is wrong.
    if (answer !== -EINVAL) return answer
    const state = yield* unlocked(core, () => calls.call("mapping_part", caller, part))
    // One that is there has come since that answer, and gets its own.
    return state === PartState.None ? Answer.DONE : yield* unlocked(core, retire)
  }

  /** Between the two calls nobody can change the bytes, so the look at them and the end of the part are one step. */
  private whileBusy(subject: Subject, given: Rescue | undefined): PartWait | number {
    const { calls, caller, part } = subject
    const taken = calls.call("mapping_busy", caller, part, Busy.Take)
    if (taken > 0) return { part, holder: taken }
    if (taken < 0) return taken
    let answer: number
    let released: number
    try {
      const isLost = given !== undefined && this.isAllGivenUp(subject, given)
      answer = calls.call("mapping_retire", caller, part, isLost)
    } finally {
      released = calls.call("mapping_busy", caller, part, Busy.Release)
    }
    if (released !== Answer.DONE) throw new Error("Could not release the shared file buffer")
    return answer
  }

  /** All that is newer than `Saved` was tried, and nothing has come since. */
  private isAllGivenUp({ calls, caller, part }: Subject, given: Rescue): boolean {
    if (this.lostFrom(part, given) === 0) return false
    if (calls.call("mapping_part", caller, part) !== PartState.Full) return false
    return calls.part().brings === given.stamp
  }

  /** So many pages of the part that has this number now were given up. */
  private lostFrom(part: number, given: Rescue | undefined): number {
    return given && this.owner.homes.get(part) === given.buffer ? given.lost : 0
  }

  /** Whether its last bytes are for this Worker to save. */
  private *isOurs(subject: Subject): Waiting<boolean> {
    const { isDisk, rows } = this.owner
    const row = yield* this.dirty(subject)
    if (!row) return false
    if (isDisk || !row.stored) return true
    rows.wakeDisk()
    return false
  }

  private mayGiveUp(errno: number): boolean {
    const { onLost, rows } = this.owner
    return errno === -EIO && onLost !== undefined && rows.isDiskGone
  }

  /** `undefined` when even that did not get through the part. */
  private *rescue(subject: Subject): Waiting<Rescue | undefined> {
    const buffer = this.owner.homes.get(subject.part)
    if (!buffer) return undefined
    const rescue = new Rescue(subject.core, buffer)
    const errno = yield* this.pass({ ...subject, calls: rescue.calls }, buffer)
    return errno === Answer.DONE || errno === -EAGAIN ? rescue : undefined
  }

  /** The row, when it has bytes that the file's pages lack. */
  private *dirty({ core, calls, caller, part }: Subject): Waiting<Row | undefined> {
    const state = yield* unlocked(core, () => calls.call("mapping_part", caller, part))
    if (state !== PartState.Full) return undefined
    const row = calls.part()
    return row.brings === row.saved ? undefined : row
  }

  /** Asks for its buffer. Whether that doesn't come, although the part is still there. */
  private *lacksHome(part: number): Waiting<boolean> {
    const { homes, rows } = this.owner
    const inode = rows.inodeOf(part)
    for (let tries = 0; tries < BUFFER_TRIES && !homes.get(part); tries++) yield { part }
    return !homes.get(part) && rows.isOf(part, inode)
  }

  private *pass(subject: Subject, buffer: SharedArrayBuffer): Waiting<number> {
    const { core, calls, caller, part } = subject
    const { homes, givesTurns } = this.owner
    const needs = this.owner.needs(core)
    const transfer = new PageTransfer<T>({
      calls,
      caller,
      part,
      action: Pages.Save,
      buffer,
      current: (id) => homes.get(id),
      capture: needs.capture,
    })
    for (;;) {
      const result = transfer.step()
      if (typeof result === "object") {
        const errno = yield* this.wanted(caller, part, needs, result)
        // What the wait was for is no longer needed once the bytes are saved or the part has gone.
        if (errno < 0) return (yield* this.isStill(subject, buffer)) ? errno : -EAGAIN
      } else if (result === Answer.BUSY) yield* lockWait(core)
      else if (result === -EAGAIN && (yield* this.isStill(subject, buffer))) yield { turn: true }
      else if (result !== PageProgress.More) return result
      else if (givesTurns) yield { turn: true }
    }
  }

  /**
   * It is the part that the pass began with, and has something to save. Its holder may only have let go in the moment between two looks,
   * and then what the pass has done until now stays done.
   */
  private *isStill(subject: Subject, buffer: SharedArrayBuffer): Waiting<boolean> {
    return this.owner.homes.get(subject.part) === buffer && Boolean(yield* this.dirty(subject))
  }

  private *wanted(
    caller: number,
    part: number,
    needs: Needs<T>,
    result: Exclude<PageResult<T>, number>,
  ): Waiting<number> {
    if ("need" in result) return yield* needs.bring(caller, result.need)
    yield { part, holder: result.holder }
    return Answer.DONE
  }

  private *subject(part: number, by?: number): Waiting<Subject> {
    let core = this.owner.core()
    while (!core) {
      yield { settles: pause() }
      core = this.owner.core()
    }
    return { core, calls: new MappingCalls(core), caller: by ?? core.caller(0), part }
  }
}

/** A Worker sleeps until the kernel's lock is free. The page may not, so it looks again later. */
export function* lockWait({ around }: RustCore): Waiting<void> {
  try {
    around.awaitLock()
  } catch (error) {
    if (!(error instanceof LockTaken)) throw error
    yield { settles: pause() }
  }
}

/** Whatever the call has left on the stage is there until the next one. */
export function* unlocked(core: RustCore, call: () => number): Waiting<number> {
  let answer = call()
  while (answer === Answer.BUSY) {
    yield* lockWait(core)
    answer = call()
  }
  return answer
}

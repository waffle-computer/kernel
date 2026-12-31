/**
 * What a call of `read` has come to. In the mode `TIMED` it asks for several keys, or for those that there are once none has come for a
 * while. The core in Rust hands it each key at once, and the call keeps them until it is over.
 */
import { MICROSECONDS } from "../../lock/watch.ts"
import type { Note, Rules } from "../../threads.ts"
import { TerminalKnown } from "./known.ts"
import { Mode } from "./plan.ts"
import {
  LINE_IN_READ,
  OUT_OF_TIME,
  PASSED_OVER,
  SEEN_AFTER_TAKING,
  TerminalProperty,
} from "./properties.ts"
import { LEAST_KEYS, TENTHS } from "./tables.ts"

const TENTH_MS = 100
/** After so long without a key the call is over. */
const PATIENCE = TENTHS * TENTH_MS * MICROSECONDS
/** The core and the notes round their times differently. */
const NEARLY = PATIENCE - MICROSECONDS

interface Call {
  /** When it was first tried. */
  readonly step: number
  readonly at: number
  /** The modes in which it may have begun. It keeps to that one until it is over. */
  modes: readonly number[]
  /** It has waited, so it has begun. One that was stopped begins anew. */
  hasWaited: boolean
  /** When its latest try began. The core looks at the clock after that. */
  triedAt: number
  /** Its time runs from that try, which has got some keys or seen new ones. */
  runsFrom: number
  /** From where it ran when this try began, if what the try has seen has changed that. */
  ranFrom: number | undefined
  /** There were new keys when it had the lock only to try again, and it has not seen them since. */
  hasPassedOver: boolean
  /** Keys have come, and it has not found any that it could take since. They may have been waiting for the end of their line. */
  hasNew: boolean
  /** It has taken what it answers with. Keys that it sees after that are for the next call, or for its next try if it goes on. */
  hasTaken: boolean
  /** It ends with what it has got, however little that is. */
  mayEnd: boolean
  /** So many bytes it has got already. */
  kept: number
  /** There were keys for it when it began, or some have come since. */
  hasSeen: boolean
  /** Some input was thrown away since it was first tried. */
  hasLost: boolean
  /** When it last had the lock, there was something for it. */
  couldTake: boolean
  /** It has got a line, and the core is one that ends the call with that. */
  hasLine: boolean
}
const isTimed = ({ modes }: Call): boolean => modes.every((mode) => mode === (Mode.TIMED as number))

export class Reader {
  private call: Call | undefined
  constructor(private readonly rules: Rules) {}
  /** Each try says so. `isReady` when keys have come before. */
  tries({ step, at }: Note, modes: readonly number[], isReady: boolean): void {
    this.settings(modes)
    if (this.call) {
      this.call.triedAt = at
      this.call.ranFrom = undefined
    }
    this.call ??= {
      step,
      at,
      modes,
      hasWaited: false,
      triedAt: at,
      runsFrom: Infinity,
      ranFrom: undefined,
      hasPassedOver: false,
      hasNew: true,
      hasTaken: false,
      mayEnd: false,
      kept: 0,
      hasSeen: isReady,
      hasLost: false,
      couldTake: isReady,
      hasLine: false,
    }
  }
  /** It gives the lock back, and `isReady` says whether it leaves something that it could have. The core in Rust takes all at once. */
  looked(isReady: boolean): void {
    const { call } = this
    if (call === undefined) return
    call.couldTake = isReady
    if (!isReady || !call.hasNew) return
    call.hasNew = false
    if (call.hasTaken) return this.rules.sometimes(SEEN_AFTER_TAKING)
    call.ranFrom = call.runsFrom
    this.runs(call)
  }
  private runs(call: Call): void {
    call.runsFrom = call.triedAt
    call.hasPassedOver = false
  }
  /** It has had the lock only to make this try once more. So it has not seen the keys that were there then. */
  triesAgain(): void {
    const { call } = this
    if (call?.ranFrom === undefined) return
    call.runsFrom = call.ranFrom
    call.hasNew = true
    call.hasPassedOver = true
  }
  /** What it leaves is for later. With a line the call is over if `endsIt`, whatever it has asked for. */
  takes(isLine: boolean, endsIt: boolean): void {
    const call = this.call!
    call.hasNew = false
    call.hasTaken = true
    if (!isLine) return
    if (isTimed(call)) this.rules.sometimes(LINE_IN_READ)
    call.hasLine = endsIt
  }
  waits(): void {
    if (this.call) this.call.hasWaited = true
  }
  /** There may be other settings now. */
  settings(modes: readonly number[]): void {
    const { call } = this
    if (call?.hasWaited === false) call.modes = call.modes.concat(modes)
  }
  comes(): void {
    const { call } = this
    if (call === undefined) return
    call.hasNew = true
    call.hasSeen = true
  }
  /** The input was thrown away. */
  drops(): void {
    if (this.call) this.call.hasLost = true
  }
  /** Its process is stopped. After that the call begins anew, or ends with what it has got. */
  stops(): void {
    const { call } = this
    if (call === undefined) return
    call.mayEnd = true
    call.hasWaited = false
  }
  get since(): number {
    return this.call!.step
  }
  /** It has seen some keys and is not over. */
  get wantsMore(): boolean {
    return this.call?.hasSeen === true
  }
  /** So many keys it may still ask for. It may leave fewer than that and wait for more. */
  get needs(): number {
    const { call } = this
    return call?.modes.includes(Mode.TIMED) === true ? LEAST_KEYS - call.kept : 0
  }
  /** Its time runs, so it goes on when nobody tells it anything. */
  get hasLimit(): boolean {
    return this.call !== undefined && isTimed(this.call) && this.call.runsFrom < Infinity
  }
  /** It has got some keys and is not over. */
  get keeps(): boolean {
    return this.call !== undefined && this.call.kept > 0
  }
  /**
   * The known fault may have ended it, see `TerminalKnown.END_OF_DROPPED_INPUT`. Its time runs from a key that it has seen, so it is at
   * least as old as that.
   */
  isRobbed(now: number): boolean {
    const { call } = this
    if (call === undefined || !call.hasLost || call.couldTake) return false
    return call.modes.includes(Mode.TIMED) && now - call.at >= PATIENCE
  }
  gets({ a: count, b: goesOn, step, at }: Note, isShut: boolean): void {
    const call = this.call!
    call.kept += count
    if (goesOn !== 0) {
      this.runs(call)
      call.hasTaken = false
      return
    }
    this.call = undefined
    const { mayEnd, runsFrom, kept, hasLine, hasPassedOver, couldTake } = call
    const isShort = isTimed(call) && kept < LEAST_KEYS && !mayEnd && !isShut
    // When the keys that it has passed over were still there, its time has begun again with them, and it must not leave them.
    const hasLeftKeys = hasPassedOver && couldTake
    const isOver = !hasLeftKeys && at - runsFrom >= NEARLY
    if (isShort && isOver) this.rules.sometimes(OUT_OF_TIME)
    if (isShort && isOver && hasPassedOver) this.rules.sometimes(PASSED_OVER)
    if (isShort && !isOver && hasLine) this.rules.sometimes(TerminalKnown.LINE_ENDS_A_READ)
    this.rules.always(
      TerminalProperty.LINES,
      !isShort || isOver || hasLine,
      "a reader got fewer keys than it had asked for, and its time was not over",
      `${kept} instead of ${LEAST_KEYS} at step ${step}`,
    )
  }
}

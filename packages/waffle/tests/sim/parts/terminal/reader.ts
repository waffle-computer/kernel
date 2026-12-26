/**
 * What a call of `read` has come to. In the mode `TIMED` it asks for several keys, or for those that there are once none has come for a
 * while. The core in Rust hands it each key at once, and the call keeps them until it is over.
 */
import { MICROSECONDS } from "../../lock/watch.ts"
import type { Note, Rules } from "../../threads.ts"
import { TerminalKnown } from "./known.ts"
import { Mode } from "./plan.ts"
import { LINE_IN_READ, TerminalProperty } from "./properties.ts"
import { LEAST_KEYS, TENTHS } from "./tables.ts"

const TENTH_MS = 100
/** After so long without a key the call is over. */
const PATIENCE = TENTHS * TENTH_MS * MICROSECONDS
/** The core in Rust asks for the time before it has the lock, and a key may come in between. */
const NEARLY = PATIENCE / 2

interface Call {
  /** When it was first tried. */
  readonly step: number
  readonly at: number
  /** The modes in which it may have begun. It keeps to that one until it is over. */
  modes: readonly number[]
  /** It has waited, so it has begun. One that was stopped begins anew. */
  hasWaited: boolean
  /** When the last key came, or when the call was first tried. */
  keyAt: number
  /** Its time may have been over once. */
  isOver: boolean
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
    this.call ??= {
      step,
      at,
      modes,
      hasWaited: false,
      keyAt: at,
      isOver: false,
      kept: 0,
      hasSeen: isReady,
      hasLost: false,
      couldTake: isReady,
      hasLine: false,
    }
  }
  /** It gives the lock back. */
  looked(isReady: boolean): void {
    if (this.call) this.call.couldTake = isReady
  }
  /** `endsIt` when the call is over then, whatever it has asked for. */
  takesLine(endsIt: boolean): void {
    const call = this.call!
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
  comes(at: number): void {
    const { call } = this
    if (call === undefined) return
    call.isOver ||= at - call.keyAt >= NEARLY
    call.keyAt = at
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
    call.isOver = true
    call.hasWaited = false
  }
  get since(): number {
    return this.call!.step
  }
  /** It has seen some keys and is not over. */
  get wantsMore(): boolean {
    return this.call?.hasSeen === true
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
    if (goesOn !== 0) return
    this.call = undefined
    const { isOver, keyAt, kept, hasLine } = call
    const mayBeShort = isOver || isShut || at - keyAt >= NEARLY
    const isShort = isTimed(call) && kept < LEAST_KEYS && !mayBeShort
    if (isShort && hasLine) this.rules.sometimes(TerminalKnown.LINE_ENDS_A_READ)
    this.rules.always(
      TerminalProperty.LINES,
      !isShort || hasLine,
      "a reader got fewer keys than it had asked for, and its time was not over",
      `${kept} instead of ${LEAST_KEYS} at step ${step}`,
    )
  }
}

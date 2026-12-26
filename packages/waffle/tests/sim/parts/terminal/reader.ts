/**
 * What a call of `read` has come to. In the mode `TIMED` it asks for several keys, or for those that there are once none has come for a
 * while. The core in Rust hands it each key at once, and the call keeps them until it is over.
 */
import { MICROSECONDS } from "../../lock/watch.ts"
import type { Note, Rules } from "../../threads.ts"
import { Mode } from "./plan.ts"
import { TerminalProperty } from "./properties.ts"
import { LEAST_KEYS, TENTHS } from "./tables.ts"

const TENTH_MS = 100
/** After so long without a key the call is over. */
const PATIENCE = TENTHS * TENTH_MS * MICROSECONDS
/** The core in Rust asks for the time before it has the lock, and a key may come in between. */
const NEARLY = PATIENCE / 2

interface Call {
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
}

export class Reader {
  private call: Call | undefined
  constructor(private readonly rules: Rules) {}
  /** Each try says so. */
  tries({ at }: Note, modes: readonly number[]): void {
    this.settings(modes)
    this.call ??= { modes, hasWaited: false, keyAt: at, isOver: false, kept: 0 }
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
  }
  /** Its process is stopped. After that the call begins anew, or ends with what it has got. */
  stops(): void {
    const { call } = this
    if (call === undefined) return
    call.isOver = true
    call.hasWaited = false
  }
  /** It has got some keys and is not over. */
  get keeps(): boolean {
    return this.call !== undefined && this.call.kept > 0
  }
  gets({ a: count, b: goesOn, step, at }: Note, isShut: boolean): void {
    const call = this.call!
    call.kept += count
    if (goesOn !== 0) return
    this.call = undefined
    const { modes, isOver, keyAt, kept } = call
    const isTimed = modes.every((mode) => mode === (Mode.TIMED as number))
    this.rules.always(
      TerminalProperty.LINES,
      !isTimed || kept >= LEAST_KEYS || isOver || isShut || at - keyAt >= NEARLY,
      "a reader got fewer keys than it had asked for, and its time was not over",
      `${kept} instead of ${LEAST_KEYS} at step ${step}`,
    )
  }
}

/**
 * Calls at a pipe that nobody waits for. Such a call never sleeps, and hears that nothing goes only when that was so while it
 * looked. What it found then is what the simulator saw of the pipe, and not what the call says.
 */
import { BLOCK_BYTES, NONE, PIPE_BUF, SMALL_PIPE_BYTES } from "../../../../kernel/tables/layout.ts"
import { Seen } from "../../lock/watch.ts"
import type { Note, Rules } from "../../threads.ts"
import { Called } from "../calls.ts"
import { isTrying, N, type PipePlan, Saw } from "./plan.ts"
import type { Waits } from "./waits.ts"

export const TRIES = "pipe.tries"
export const TriesMoment = {
  /** A writer heard that there is no room, and a reader that there is nothing. */
  NO_ROOM: "pipe.no-room-for-a-try",
  NOTHING: "pipe.nothing-for-a-try",
  /** Something of a long write had gone in by then. */
  PART: "pipe.only-a-part-for-a-try",
} as const
/** There was room for some of the last piece of a long write, and none of it went in. Seeds hardly ever come to that. */
export const LAST_PIECE = "pipe.no-room-for-the-last-piece"

/** The pipe as it was when an actor last gave the lock back in its call. */
interface Found {
  readonly held: number
  readonly room: number
  readonly writers: number
}

export class Tries {
  private readonly found = new Map<number, Found>()
  private writers = 1
  private isInRust = false
  constructor(
    private readonly rules: Rules,
    private readonly plan: PipePlan,
    private readonly waits: Waits,
  ) {}
  /** After each note, when `held` bytes are in the pipe. */
  look({ actor, kind, b, step }: Note, held: number): void {
    if (kind === Saw.WRITERS) this.writers = b
    if (kind === N.IN_RUST) this.isInRust = true
    // What it found in one call says nothing about the next one.
    if (kind === N.WRITES || kind === N.GOT) this.found.delete(actor)
    if (kind === Seen.LOCK && b === 0) {
      const size = this.waits.block === NONE ? SMALL_PIPE_BYTES : BLOCK_BYTES
      this.found.set(actor, { held, room: size - held, writers: this.writers })
    }
    if (kind !== Called.SLEEPS) return
    this.rules.always(
      TRIES,
      !isTrying(this.plan, actor),
      "somebody sleeps at a pipe that it does not want to wait for",
      `actor ${actor} at step ${step}`,
    )
  }
  /** A write of `whole` bytes heard that no more of them go in now. */
  hasNoRoom({ actor, step }: Note, whole: number): void {
    const { rules, isInRust } = this
    const left = this.waits.wants.get(actor)!
    const room = this.found.get(actor)?.room
    // A small one goes in as a whole. With the core in TypeScript that also goes for the last piece of a long one.
    const isAllOrNone = (isInRust ? whole : left) <= PIPE_BUF
    const needs = isAllOrNone ? left : 1
    rules.always(
      TRIES,
      room !== undefined && room < needs,
      room === undefined
        ? "a writer was told that there is no room, and nobody had looked"
        : "a writer was told that there is no room, and there was",
      `actor ${actor} at step ${step}, with room for ${room} of ${left} bytes`,
    )
    rules.sometimes(TriesMoment.NO_ROOM)
    if (left < whole) rules.sometimes(TriesMoment.PART)
    if (isAllOrNone && whole > PIPE_BUF && room) rules.sometimes(LAST_PIECE)
  }
  /** `isOver` when everybody has said that it closes the end that takes bytes. The pipe has to count none of them any more either. */
  hasNothing({ actor, step }: Note, isOver: boolean): void {
    const found = this.found.get(actor)
    this.rules.always(
      TRIES,
      found !== undefined && found.held === 0,
      found
        ? "a reader was told that there is nothing, and there was"
        : "a reader was told that there is nothing, and nobody had looked",
      `actor ${actor} at step ${step}, with ${found?.held} bytes in the pipe`,
    )
    this.rules.always(
      TRIES,
      !isOver || found?.writers !== 0,
      "a reader was told to come again, although nobody can write any more",
      `actor ${actor} at step ${step}`,
    )
    this.rules.sometimes(TriesMoment.NOTHING)
  }
}

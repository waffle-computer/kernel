/**
 * Calls at a pipe that nobody waits for. Such a call never sleeps, and hears that nothing goes only when that was so while it
 * looked. What it found then is what the simulator saw of the pipe, and not what the call says.
 */
import { BLOCK_BYTES, NONE, PIPE_BUF, SMALL_PIPE_BYTES } from "../../../kernel/core.ts"
import { Seen } from "../../lock/watch.ts"
import type { Note, Rules } from "../../threads.ts"
import { Called } from "../calls.ts"
import { isTrying, type PipePlan, processesOf, Saw } from "./plan.ts"
import type { Waits } from "./waits.ts"

export const TRIES = "pipe.tries"
export const TriesMoment = {
  /** A writer heard that there is no room, and a reader that there is nothing. */
  NO_ROOM: "pipe.no-room-for-a-try",
  NOTHING: "pipe.nothing-for-a-try",
  /** Something of a long write had gone in by then. */
  PART: "pipe.only-a-part-for-a-try",
} as const

/** The pipe as it was when an actor last gave the lock back. */
interface Found {
  readonly held: number
  readonly room: number
  readonly writers: number
}

export class Tries {
  private readonly found = new Map<number, Found>()
  private writers: number
  constructor(
    private readonly rules: Rules,
    private readonly plan: PipePlan,
    private readonly waits: Waits,
  ) {
    this.writers = processesOf(plan)
  }
  /** After each note, when `held` bytes are in the pipe. */
  look({ actor, kind, b, step }: Note, held: number): void {
    if (kind === Saw.WRITERS) this.writers = b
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
    const left = this.waits.wants.get(actor)!
    const { room } = this.found.get(actor)!
    const { rules } = this
    // A small one goes in as a whole. That also goes for the last piece of a long one with the core in TypeScript.
    const needs = left <= PIPE_BUF ? left : 1
    rules.always(
      TRIES,
      room < needs,
      "a writer was told that there is no room, and there was",
      `actor ${actor} at step ${step}, with room for ${room} of ${left} bytes`,
    )
    rules.sometimes(TriesMoment.NO_ROOM)
    if (left < whole) rules.sometimes(TriesMoment.PART)
  }
  /** `isOver` when everybody has said that it closes the end that takes bytes. The pipe has to count none of them any more either. */
  hasNothing({ actor, step }: Note, isOver: boolean): void {
    const { held, writers } = this.found.get(actor)!
    this.rules.always(
      TRIES,
      held === 0 && !(isOver && writers === 0),
      held > 0
        ? "a reader was told that there is nothing, and there was"
        : "a reader was told to come again, although nobody can write any more",
      `actor ${actor} at step ${step}, with ${held} bytes in the pipe`,
    )
    this.rules.sometimes(TriesMoment.NOTHING)
  }
}

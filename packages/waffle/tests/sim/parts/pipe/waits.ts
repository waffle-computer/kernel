/**
 * Nobody sleeps on while the pipe has something for it. The kernel calls everybody who waits for it, so this also holds for each
 * of several. That somebody was called is what the simulator saw, and not what the kernel notes about those who wait.
 */
import {
  BLOCK_BYTES,
  NONE,
  P,
  PIPE_BUF,
  SMALL_PIPE_BYTES,
} from "../../../../kernel/tables/layout.ts"
import { Seen } from "../../lock/watch.ts"
import { Happened, type Note, type Rules } from "../../threads.ts"
import { Called } from "../calls.ts"
import { rowOf } from "../tables.ts"
import { borrowerOf, N, type PipePlan, processesOf, readerOf, Saw, slotOf } from "./plan.ts"

export const WAITS = "pipe.waits"
/** Somebody found nothing for it and was called before it slept, so it looked again. */
export const EARLY = "pipe.called-before-its-sleep"

export class Waits {
  private readonly asleep = new Set<number>()
  /** Whose process was called since it last looked. Its Worker is woken a few steps later. */
  private readonly called = new Set<number>()
  /** Who has given the lock back in a call and has neither slept nor answered since, and whether it was called meanwhile. */
  private readonly awake = new Map<number, boolean>()
  /** Who has changed the pipe and is still in that call. It calls the others before the call is over. */
  private readonly busy = new Set<number>()
  /** Who has closed the end that gives bytes. */
  private readonly left = new Set<number>()
  /** What a writer asks one call to write. */
  readonly wants = new Map<number, number>()
  /** The one that the pipe has its bytes in, or none. */
  block: number = NONE
  constructor(
    private readonly rules: Rules,
    private readonly plan: PipePlan,
  ) {}
  isWriter(actor: number): boolean {
    return actor < readerOf(this.plan, 0)
  }
  /** Nobody can read any more. */
  get isUnread(): boolean {
    return this.left.size === processesOf(this.plan)
  }
  get hasSleepingWriter(): boolean {
    return Array.from(this.asleep).some((actor) => this.isWriter(actor))
  }
  hear({ actor, kind, a, b }: Note): void {
    if (kind === Called.CHANGED) return this.calls(a)
    if (kind === Seen.LOCK) this.looks(actor, b)
    else this.awake.delete(actor)
    this.asleep.delete(actor)
    switch (kind) {
      case Called.SLEEPS:
        this.asleep.add(actor)
        return void this.busy.delete(actor)
      case N.WRITES:
        return void this.wants.set(actor, a)
      case N.LEFT:
        return void this.left.add(actor)
      // It may have ended before it called anybody. The page looks after that.
      case Happened.DIED:
        return void this.busy.add(actor)
      case N.BURIED:
        this.left.add(this.plan.ends!)
        this.busy.delete(this.plan.ends!)
        return void this.busy.delete(actor)
      case Saw.NEED:
        // Returning blocks clears the request under the lock. The borrower calls the writers after it unlocks.
        if (b === 0 && this.plan.borrows > 0 && actor === borrowerOf(this.plan))
          this.busy.add(actor)
        return
      case Saw.BLOCK:
        this.block = b
        return void this.busy.add(actor)
      case Saw.HEAD:
      case Saw.TAIL:
        return void this.busy.add(actor)
      case N.WROTE:
      case N.GOT:
      case N.BORROWED:
      case N.RELEASED:
      case N.REFUSED:
        return void this.busy.delete(actor)
    }
  }
  private looks(actor: number, lock: number): void {
    if (lock !== 0) {
      if (this.awake.get(actor)) this.rules.sometimes(EARLY)
      return void this.awake.delete(actor)
    }
    // It has looked, and hears of whatever comes after that.
    this.called.delete(actor)
    this.awake.set(actor, false)
  }
  private calls(word: number): void {
    for (let actor = 0; actor < processesOf(this.plan); actor++) {
      if (rowOf(slotOf(actor)) + P.Wake !== word) continue
      this.called.add(actor)
      if (this.awake.has(actor)) this.awake.set(actor, true)
    }
  }
  /** After each note, when `held` bytes are in the pipe. */
  look({ step }: Note, held: number): void {
    if (this.busy.size > 0) return
    for (const actor of this.asleep) if (!this.called.has(actor)) this.lookAt(actor, held, step)
  }
  private lookAt(actor: number, held: number, step: number): void {
    const size = this.block === NONE ? SMALL_PIPE_BYTES : BLOCK_BYTES
    const isWriter = this.isWriter(actor)
    if (isWriter && this.isUnread)
      return this.rules.always(
        WAITS,
        false,
        "a writer sleeps although nobody can read any more",
        `actor ${actor} at step ${step}`,
      )
    // A long write goes in piece by piece, but it is not called for a few bytes.
    const needs = Math.min(this.wants.get(actor) ?? 0, PIPE_BUF)
    this.rules.always(
      WAITS,
      isWriter ? size - held < needs : held === 0,
      isWriter
        ? "a writer sleeps although there is room"
        : "a reader sleeps although there are bytes",
      `actor ${actor} at step ${step}, with ${held} of ${size} bytes in the pipe`,
    )
  }
}

/** The part of the bridge's `host` that moves bytes of shared file parts. All numbers are i32. */
import { BLOCK } from "../../abi/calls.ts"
import { Caller } from "../../core/shared-numbers.ts"
import { Unfinished } from "../../worker/task/unfinished.ts"
import type { FileParts } from "./parts.ts"

export class FileImports {
  private readonly waiting = new Map<number, Unfinished>()

  constructor(readonly parts: FileParts) {}

  readonly need = (_caller: number): number => this.parts.need()

  readonly take = (caller: number, part: number): number => this.parts.take(caller, part)

  readonly finish = (caller: number, part: number, answer: number, write: number): void =>
    this.parts.finish(caller, part, answer, write !== 0)

  /** One look. 0, a positive errno, or `BLOCK`, and then the host has to make the same call again after the thread has slept. */
  readonly wait = (caller: number, part: number): number => {
    const slot = caller & Caller.SLOT
    const answer = this.parts.look(this.callOf(slot), part)
    if (answer === BLOCK) return BLOCK
    this.forget(slot)
    return Math.abs(answer)
  }

  /** What the call of this thread knows from one look to the next. */
  callOf(slot: number): Unfinished {
    const known = this.waiting.get(slot)
    if (known) return known
    const by = new Unfinished(slot)
    this.waiting.set(slot, by)
    return by
  }
  /** The call of this thread is over. */
  forget(slot: number): void {
    this.waiting.delete(slot)
  }
  forgetAll(): void {
    this.waiting.clear()
  }
  /** The calls of another step wait for themselves. Answers what brings back those of this one. */
  putAllAside(): () => void {
    const all = Array.from(this.waiting)
    this.forgetAll()
    return () => {
      for (const [slot, by] of all) this.waiting.set(slot, by)
    }
  }
  /** The calls of a signal handler wait for themselves. Answers what brings this one back. */
  putAside(slot: number): () => void {
    const by = this.waiting.get(slot)
    this.forget(slot)
    return () => {
      if (by) this.waiting.set(slot, by)
    }
  }
}

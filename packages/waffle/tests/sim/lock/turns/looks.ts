/** Which looks of the page at a taken lock are the same as one before. */
import { type Access, Op } from "../../engine.ts"
import type { Note } from "../../threads.ts"
import { LOCK } from "../watch.ts"
import { N } from "./plan.ts"

/** The page says these while it waits. Everything else that anybody says is news. */
const WAITS: ReadonlySet<number> = new Set([N.LOOKS, N.ASKS, N.ASKED])
const READS: ReadonlySet<number> = new Set([Op.READ, Op.LOAD])
/** A swap of the lock that changes it is noted. */
const isNews = ({ op, address }: Access): boolean =>
  !READS.has(op) && !(op === Op.CHANGE && address === LOCK)

/**
 * While two calls of the page wait, a message for one of them is always there, so the page looks for ten milliseconds before
 * anybody else goes on. The same call then finds the same words at the same place of its look, the same calls wait beside it,
 * and nobody else has done anything. Whoever goes on there does what it would have done one look earlier. Only the time is
 * another one, and pauses try that.
 */
export class Looks {
  private next = 0
  private actor = -1
  /** The call that looks, and how many accesses its look has made. */
  private call: number | undefined
  private place = 0
  /** All since the last news. */
  private readonly seen = new Set<string>()
  constructor(
    private readonly page: number,
    private readonly notes: readonly Note[],
  ) {}

  /** For each access of a run, one after the other. */
  isRepeated(access: Access): boolean {
    const { actor, op, address, value } = access
    this.hear(access.step)
    if (actor !== this.actor) this.seen.clear()
    this.actor = actor
    if (actor !== this.page || this.call === undefined) return false
    const what = `${this.call} ${this.place++} ${op} ${address} ${value}`
    const isRepeated = this.seen.has(what)
    if (isNews(access)) this.seen.clear()
    this.seen.add(what)
    return isRepeated
  }
  /** What was said before this access. */
  private hear(step: number): void {
    const { notes, seen } = this
    for (; this.next < notes.length && notes[this.next]!.step < step; this.next++) {
      const { kind, a } = notes[this.next]!
      if (!WAITS.has(kind)) seen.clear()
      if (kind !== N.LOOKS && kind !== N.CALLS) continue
      this.call = a
      this.place = 0
    }
  }
}

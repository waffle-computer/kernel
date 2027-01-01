/** Which looks of the page at a taken lock are the same as one before. */
import { type Access, Op } from "../../engine.ts"
import { Happened, type Note } from "../../threads.ts"
import { LOCK, Seen } from "../watch.ts"
import { N } from "./plan.ts"

/** The page says these while it waits. Everything else that anybody says is news. */
const WAITS: ReadonlySet<number> = new Set([N.LOOKS, N.ASKS, N.ASKED])
const READS: ReadonlySet<number> = new Set([Op.READ, Op.LOAD])
/** A swap of the lock that changes it is noted. */
const isNews = ({ op, address }: Access): boolean =>
  !READS.has(op) && !(op === Op.CHANGE && address === LOCK)
/** When whoever says this can go on by itself, in microseconds. */
function limitOf({ kind, a, b, at }: Note): number | undefined {
  if (kind === Seen.SLEEPS) return at + b
  return kind === Happened.HELD ? at + a : undefined
}

/**
 * While two calls of the page wait, a message for one of them is always there, so the page looks for ten milliseconds before
 * anybody else goes on. The same call then finds the same words at the same place of its look, the same calls wait beside it,
 * and nobody else has done anything. Whoever goes on there does what it would have done one look earlier. Only the time is
 * another one, and pauses try that.
 *
 * Somebody whose sleep or pause runs out says nothing, but can go on from then. So that is news too, as soon as a note of the
 * page tells the time. The page says something in the middle of each look too. Each of its accesses is then kept once more: when the time
 * runs out within a look, its last ones there and the first ones of the next look.
 */
export class Looks {
  private next = 0
  private actor = -1
  /** The call that looks, and how many accesses its look has made. */
  private call: number | undefined
  private place = 0
  /** All since the last news. */
  private readonly seen = new Set<string>()
  /** Until when others sleep or stand still. */
  private readonly limits = new Map<number, number>()
  constructor(
    private readonly page: number,
    private readonly notes: readonly Note[],
  ) {}

  /** Goes on by one access, and answers whether that one is repeated. It wants each access of a run once, in order. */
  advance(access: Access): boolean {
    const { actor, op, address, value } = access
    this.hear(access.step)
    if (actor !== this.actor) this.seen.clear()
    this.actor = actor
    this.limits.delete(actor)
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
      const note = notes[this.next]!
      const { kind, a } = note
      if (this.isLate(note) || !WAITS.has(kind)) seen.clear()
      if (kind !== N.LOOKS && kind !== N.CALLS) continue
      this.call = a
      this.place = 0
    }
  }
  /** Whether somebody's time has run out by then. */
  private isLate(note: Note): boolean {
    const { limits } = this
    const over = Array.from(limits).filter(([, limit]) => limit <= note.at)
    for (const [actor] of over) limits.delete(actor)
    const limit = limitOf(note)
    if (limit !== undefined) limits.set(note.actor, limit)
    return over.length > 0
  }
}

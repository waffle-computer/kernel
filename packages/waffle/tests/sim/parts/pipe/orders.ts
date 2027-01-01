/** Two actors at one pipe: each goes on in the middle of the other one's calls, or one stands still there. */
import { KEPT_BLOCKS, SMALL_PIPE_BYTES } from "../../../../kernel/tables/layout.ts"
import type { Case, Pause, ThreadSuite } from "../../engine.ts"
import { LockOrders } from "../../lock/lock-orders.ts"
import { searchOf } from "../../lock/scripted.ts"
import { AT } from "../../lock/tables.ts"
import { everyEndOf } from "../every-end.ts"
import { allReach, everyTurnOf, everyTwoTurnsOf } from "../every-turn.ts"
import { BEGAN_ANEW, TAKEN_BACK } from "./beginnings.ts"
import { borrowerOf, N, ONE_STEP, type PipePlan, readerOf, Saw } from "./plan.ts"
import { GROWN, IN_VAIN, OVERTAKEN, PipeMoment } from "./rules.ts"
import { TriesMoment } from "./tries.ts"

const planFor = (writes: readonly number[]): PipePlan => ({
  isChecked: false,
  writes: [writes],
  reads: [1000],
  free: AT.blocks,
  borrows: 0,
})
const plan = planFor([])
/** The reader goes first, so it finds nothing and is about to sleep when the byte comes, or the end. */
const turns = {
  turns: allReach([plan, planFor([1])], PipeMoment.EMPTY, PipeMoment.EARLY),
  first: readerOf(plan, 0),
  other: 0,
} as const

const [LONG, SHORT] = [0, 1] as const
/** The writer fills the small ring and waits, and then nobody reads any more. */
const leaving: PipePlan = { ...planFor([12_000]), free: 0, leavesAfter: 0 }
/**
 * The second write is a long one, and all but its last piece goes in at first. A reader takes a little less than that piece needs, and
 * leaves. Another one stays, so the write still has somebody to write for.
 */
const trying: PipePlan = {
  ...leaving,
  writes: [[100, 5000]],
  reads: [1000, 1000],
  leavesAfter: 1,
  writersTry: true,
}
/** Three times as much as the small ring holds. Somebody else writes as much as one read takes, and then a byte. */
const lending: PipePlan = {
  isChecked: false,
  writes: [[12_000], [1000, 1]],
  reads: [1000],
  // The only block that a pipe may have.
  free: KEPT_BLOCKS + 1,
  borrows: 1,
}
/** The writer needs a block for its write, and somebody else still has something to write when it is gone. */
const dying: PipePlan = { ...lending, writes: [[5000, 1], [1000]], borrows: 0, ends: LONG }
/** It takes several steps for its read, and somebody else reads what is left when it is gone. */
const reading: PipePlan = {
  isChecked: false,
  writes: [[12_000], [1000]],
  reads: [20_000, 1000],
  free: AT.blocks,
  borrows: 0,
  ends: readerOf(dying, 0),
}
const [READER, BORROWER] = [readerOf(lending, 0), borrowerOf(lending)] as const
/** How long they stand still: the short writer before each of its writes, whoever has the block, the reader, and who comes last. */
const [FIRST_MS, SECOND_MS, BLOCK_MS, READER_MS, LAST_MS] = [1, 3, 2, 6, 10] as const
/**
 * Somebody has the block, so the long write fills the small ring and waits. The reader stands still before one access after the
 * other. When it has taken something by then, the next write goes over the end of the ring. Then the block is free again, and one
 * more byte moves all of that to it, while the long write still waits.
 */
class Growing extends LockOrders<PipePlan> {
  private whileBorrowed(shortMs: number): Pause[] {
    this.look([])
    const asks = this.noted(BORROWER, N.ASKS)!
    return [
      [BORROWER, this.givesBack(BORROWER, asks.step)!.own + 1, BLOCK_MS],
      [SHORT, this.accessesOf(SHORT)[0]!.own, shortMs],
    ]
  }
  *all(): Generator<Case<PipePlan>> {
    const pauses = this.whileBorrowed(FIRST_MS)
    this.look([], { pauses })
    const second = this.notes.filter((note) => note.actor === READER && note.kind === N.GOT)[1]!
    for (const { own, step } of this.accessesOf(READER))
      if (step <= second.step) yield this.standing(pauses.concat([[READER, own, READER_MS]]))
  }
  /**
   * The long writer fills the small ring and sleeps. Let the short one grow it after the borrower unlocks but before it calls
   * the long writer. The last reader leaves later so even a writer that missed the call can finish.
   */
  beforeCall(): Case<PipePlan> {
    const pauses = this.whileBorrowed(SECOND_MS)
    pauses.push([READER, this.accessesOf(READER)[0]!.own, READER_MS])
    this.look([], { pauses })
    const borrowed = this.noted(BORROWER, N.BORROWED)!
    pauses.push([BORROWER, this.givesBack(BORROWER, borrowed.step)!.own + 1, BLOCK_MS])
    return this.caseWith([], { pauses })
  }
  /** The short writer also waits between its writes. */
  private standing(pauses: readonly Pause[]): Case<PipePlan> {
    this.look([], { pauses })
    const wrote = this.noted(SHORT, N.WROTE)!
    const next = this.accessesOf(SHORT, wrote.step)[0]!
    return this.caseWith([], { pauses: pauses.concat([[SHORT, next.own, SECOND_MS]]) })
  }
}

/** The long write gets the only block on loan. Somebody else fills the small ring meanwhile, and waits with one more byte. */
const returning: PipePlan = {
  ...lending,
  writes: [[12_000], [SMALL_PIPE_BYTES, 1]],
  borrows: 0,
  leavesAfter: 2,
}
/**
 * The long writer gives its block back in vain, and stands still after it has unlocked and before it calls the short one. The reader
 * takes some bytes meanwhile, and calls nobody. It reads and leaves only much later, so even a writer that missed the call can finish.
 */
class Returning extends LockOrders<PipePlan> {
  beforeCall(): Case<PipePlan> {
    this.look([])
    const lent = this.noted(LONG, Saw.LOAN)!
    const pauses: Pause[] = [
      [LONG, this.givesBack(LONG, lent.step)!.own + 1, SECOND_MS],
      [SHORT, this.accessesOf(SHORT)[0]!.own, FIRST_MS],
      [READER, this.accessesOf(READER)[0]!.own, READER_MS],
    ]
    this.look([], { pauses })
    const cleared = this.notes.find(
      ({ actor, kind, b }) => actor === LONG && kind === Saw.NEED && b === 0,
    )!
    pauses.push([LONG, this.givesBack(LONG, cleared.step)!.own + 1, READER_MS])
    this.look([], { pauses })
    const got = this.noted(READER, N.GOT)!
    pauses.push([READER, this.accessesOf(READER, got.step)[0]!.own, LAST_MS])
    return this.caseWith([], { pauses })
  }
}

/** Both readers read twice, and the second one is the page or a program. All that is written fits into a block. */
const copying: PipePlan = {
  ...planFor([65_536]),
  reads: [1000, 20_000],
  leavesAfter: 2,
  pageReads: true,
}
/** Somebody writes a little while a long write into the empty pipe is under way. */
const filling: PipePlan = { ...planFor([]), writes: [[20_000], [1000]], reads: [1000] }
/** Whose call it is, who comes in between, and what the first one notes when its call is over. */
interface Overtaken {
  readonly plan: PipePlan
  readonly slow: number
  readonly quick: number
  readonly ends: N
  /** Once more with this one at the pipe only after both, so that the slow one finds what the quick one has left. */
  readonly last?: number
}
const readInPlace: Overtaken = {
  plan: copying,
  slow: readerOf(copying, 1),
  quick: readerOf(copying, 0),
  ends: N.GOT,
}
const writeThroughABlock: Overtaken = {
  plan: filling,
  slow: LONG,
  quick: SHORT,
  ends: N.WROTE,
  last: readerOf(filling, 0),
}
const QUICK_MS = 3
/** The slow one stands still before one access of its first call after the other, and the quick one is at the pipe meanwhile. */
class Overtaking extends LockOrders<PipePlan> {
  *all({ slow, quick, ends, last }: Overtaken): Generator<Case<PipePlan>> {
    this.look([])
    const rounds: Pause[][] = [[this.begins(quick, QUICK_MS)]]
    if (last !== undefined) rounds.push([this.begins(quick, QUICK_MS), this.begins(last, LAST_MS)])
    for (const pauses of rounds) yield* this.stops(slow, ends, pauses)
  }
  /** Somebody who stands still for so long before the first access. */
  private begins(who: number, ms: number): Pause {
    return [who, this.accessesOf(who)[0]!.own, ms]
  }
  private *stops(slow: number, ends: N, pauses: readonly Pause[]): Generator<Case<PipePlan>> {
    this.look([], { pauses })
    const over = this.noted(slow, ends)!
    for (const { own, step } of this.accessesOf(slow))
      if (step <= over.step)
        yield this.caseWith([], { pauses: pauses.concat([[slow, own, READER_MS]]) })
  }
}
const overtakingOf = (suite: ThreadSuite<PipePlan>, reaches: string, call: Overtaken) =>
  searchOf(suite, [reaches], (runner) => new Overtaking(runner, suite, call.plan, LONG).all(call))

export const pipeSearchesOf = (suite: ThreadSuite<PipePlan>) => ({
  "every-turn-of-a-pipe": everyTurnOf(suite, turns),
  "every-two-turns-of-a-pipe": everyTwoTurnsOf(suite, turns),
  "every-turn-of-a-loan": everyTurnOf(suite, {
    turns: allReach([lending, { ...lending, borrows: 2 }], PipeMoment.LENT),
    first: BORROWER,
    other: LONG,
  }),
  "every-turn-of-the-last-reader": everyTurnOf(suite, {
    turns: allReach(
      [leaving, { ...leaving, leavesAfter: 1 }],
      PipeMoment.UNREAD,
      PipeMoment.DROPPED,
    ),
    first: LONG,
    other: readerOf(leaving, 0),
  }),
  "every-turn-of-a-write-that-tries": everyTurnOf(suite, {
    turns: allReach([trying], TriesMoment.NO_ROOM, TriesMoment.PART),
    first: LONG,
    other: readerOf(trying, 0),
  }),
  "every-end-of-a-write": everyEndOf(suite, {
    plans: [dying],
    mortal: LONG,
    first: LONG,
    reaches: [PipeMoment.UNDONE],
  }),
  "every-end-of-a-read": everyEndOf(suite, {
    plans: [{ ...dying, ends: readerOf(dying, 0) }, reading],
    mortal: readerOf(dying, 0),
    first: LONG,
    reaches: [PipeMoment.UNDONE],
  }),
  "a-pipe-that-grows": searchOf(suite, [GROWN], (runner) =>
    new Growing(runner, suite, lending, BORROWER).all(),
  ),
  "a-pipe-that-grows-before-the-call": searchOf(suite, [GROWN], (runner) => [
    new Growing(runner, suite, { ...lending, leavesAfter: 1 }, BORROWER).beforeCall(),
  ]),
  "a-block-that-comes-back-before-the-call": searchOf(suite, [IN_VAIN], (runner) => [
    new Returning(runner, suite, returning, LONG).beforeCall(),
  ]),
  // An empty pipe begins anew. The writer comes when somebody has read the byte before its bytes.
  "every-end-of-a-new-beginning": everyEndOf(suite, {
    plans: [{ ...plan, writes: [[ONE_STEP], [1]], ends: LONG }],
    mortal: LONG,
    first: readerOf(dying, 0),
    lateMs: READER_MS,
    reaches: [BEGAN_ANEW, TAKEN_BACK],
  }),
  "every-stop-of-a-read-in-place": overtakingOf(suite, OVERTAKEN, readInPlace),
  "every-stop-of-a-long-read-of-a-program": overtakingOf(suite, OVERTAKEN, {
    ...readInPlace,
    plan: { ...copying, pageReads: false },
  }),
  "every-stop-of-a-write-through-a-block": overtakingOf(suite, IN_VAIN, writeThroughABlock),
  "every-end-of-a-write-through-a-block": everyEndOf(suite, {
    plans: [{ ...filling, ends: LONG }],
    mortal: LONG,
    first: LONG,
    reaches: [PipeMoment.UNDONE],
  }),
})

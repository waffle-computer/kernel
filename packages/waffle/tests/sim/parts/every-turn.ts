/**
 * Lists of orders in which one actor goes on in the middle of another one's calls, and that one in the middle of its own. Most
 * races need no more changes than these two, and seeds hardly ever come to both when only a few accesses lie between.
 */
import {
  type Access,
  type Case,
  Op,
  type Switch,
  type ThreadRunner,
  type ThreadSuite,
} from "../engine.ts"
import { type Reaches, Scripted, type Search, searchInParts } from "../lock/scripted.ts"

type Script = readonly Switch[]
const LOOKS: ReadonlySet<number> = new Set([Op.READ, Op.LOAD, Op.WAIT, Op.READ_MANY])
const COPIES: ReadonlySet<number> = new Set([Op.READ_MANY, Op.WRITE_MANY])
/** More words than a memory has. */
const MEMORY = 2 ** 32
/** All words that it touches. */
function wordsOf({ op, memory, address, value }: Access): readonly number[] {
  const first = memory * MEMORY + address
  return COPIES.has(op) ? Array.from({ length: value }, (_, i) => first + i) : [first]
}

/** Which actors use each word, and which of them change it. */
class Words {
  private readonly users = new Map<number, Set<number>>()
  private readonly writers = new Map<number, Set<number>>()
  constructor(all: readonly Access[]) {
    for (const one of all) {
      this.add(this.users, one)
      if (!LOOKS.has(one.op)) this.add(this.writers, one)
    }
  }
  private add(where: Map<number, Set<number>>, one: Access): void {
    for (const word of wordsOf(one))
      where.set(word, (where.get(word) ?? new Set<number>()).add(one.actor))
  }
  /** Whether it makes a difference if this access comes before or after one of somebody else. */
  isMeeting(one: Access): boolean {
    const others = LOOKS.has(one.op) ? this.writers : this.users
    return wordsOf(one).some((word) => {
      const who = others.get(word)
      return who !== undefined && who.size > Number(who.has(one.actor))
    })
  }
}

export class EveryTurn<Plan> extends Scripted<Plan> {
  /** The accesses of `who` after its own step `after` before which others may go on. */
  private meetings(who: number, after: number): readonly number[] {
    const all = Array.from(this.accesses())
    const words = new Words(all)
    const own = all.filter((one) => one.actor === who && one.own > after && words.isMeeting(one))
    return own.map((one) => one.own)
  }
  private changes(plan: Plan, one: number, other: number, script: Script): readonly Script[] {
    this.run(this.caseWith(script, { plan }))
    const after = script.findLast(([actor]) => actor === one)?.[1] ?? 0
    return this.meetings(one, after).map((own) => script.concat([[one, own, other]]))
  }
  /** `one` goes first, and `other` comes in the middle of its calls, or the other way round. */
  *turnsOf(plan: Plan, one: number, other: number): Generator<Case<Plan>> {
    for (const script of this.changes(plan, one, other, [])) yield this.caseWith(script, { plan })
    for (const script of this.changes(plan, other, one, [])) yield this.caseWith(script, { plan })
  }
  /** `one` goes first. */
  protected *twoTurnsOf(plan: Plan, one: number, other: number): Generator<Script> {
    for (const script of this.changes(plan, one, other, []))
      yield* this.changes(plan, other, one, script)
  }
  *bothOf(plan: Plan, one: number, other: number): Generator<Case<Plan>> {
    for (const script of this.twoTurnsOf(plan, one, other)) yield this.caseWith(script, { plan })
  }
}
/** A plan, and what at least one of its own orders must have come to. */
interface Turn<Plan> {
  readonly plan: Plan
  readonly reaches: Reaches
}
interface Turns<Plan> {
  readonly turns: readonly Turn<Plan>[]
  /** Who goes first, and who comes in between. */
  readonly first: number
  readonly other: number
}
/** Each of these plans has to come to the same. */
export const allReach = <Plan>(
  plans: readonly Plan[],
  ...reaches: Reaches
): readonly Turn<Plan>[] => plans.map((plan) => ({ plan, reaches }))

/** One of the two goes on in the middle of the other one's calls. */
export const everyTurnOf = <Plan>(
  suite: ThreadSuite<Plan>,
  { turns, first, other }: Turns<Plan>,
): Search =>
  searchInParts(
    suite,
    turns.map(({ plan, reaches }) => ({
      reaches,
      casesOf: (runner) => new EveryTurn(runner, suite, plan, first).turnsOf(plan, first, other),
    })),
  )
/** The same, and then the first one goes on in the middle of that. There are a lot more of these. */
export const everyTwoTurnsOf = <Plan>(
  suite: ThreadSuite<Plan>,
  { turns, first, other }: Turns<Plan>,
): Search =>
  searchInParts(
    suite,
    turns.map(({ plan, reaches }) => ({
      reaches,
      *casesOf(runner) {
        const orders = new EveryTurn(runner, suite, plan, first)
        yield* orders.turnsOf(plan, first, other)
        yield* orders.bothOf(plan, first, other)
      },
    })),
  )

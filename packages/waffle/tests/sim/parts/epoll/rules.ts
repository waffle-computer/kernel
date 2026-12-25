/** A change of an epoll is made as a whole or not at all, and whoever waits hears what is due. */
import { Ready } from "../../../kernel/core.ts"
import { Happened, type Note, type Rules } from "../../threads.ts"
import { Called } from "../calls.ts"
import { PartRules } from "../rules.ts"
import { hearings, When, WHENS } from "./model.ts"
import { type EpollPlan, N, PAGE, PARENT, PROGRAM, Saw } from "./plan.ts"

export const EpollProperty = {
  /** All that the parent hears fits the epoll as it was, or all of it fits what the program made of it. */
  TELLS: "epoll.tells",
  /** Calls answer what they did. */
  ANSWERS: "epoll.answers",
  /** Once nobody has the epoll any more, nothing is left of it. */
  LEFT: "epoll.left",
} as const
export const EpollMoment = {
  /** The program ended in the middle of its change, which was undone. */
  UNDONE: "epoll.undone",
  /** The parent slept, and the change itself was news. */
  WOKEN: "epoll.woken-by-the-change",
} as const
/** It ended before it had an answer, and the change was made. Only a list of orders has to come to it. */
export const KEPT = "epoll.kept"

/** What the program finds out when nobody runs any more. */
interface Found {
  /** What the epoll tells then, see `hearings`. */
  readonly later: readonly (readonly number[])[]
  /** What does not fit together in its tables, and what is left there after its end. */
  readonly wrong: readonly string[]
  readonly left: { readonly epolls: number; readonly watches: number }
}
/** One way in which it can have gone. */
interface Way {
  readonly isChanged: boolean
  readonly when: When
}
const textOf = (all: readonly (readonly number[])[]): string =>
  all.map((numbers) => `[${numbers.toSorted((a, b) => a - b).join(" ")}]`).join(" ")

class Story {
  readonly parts: PartRules
  readonly first: number[] = []
  private answer: number | undefined
  /** The program has ended, and whether it had the lock then. */
  private isDead = false
  private isHalf = false
  /** It has changed something. To have had the lock says less, because a program also takes it when it only waits for it. */
  private hasBegun = false
  private hasSlept = false
  /** The program had changed something before the parent last had the lock. */
  private wasFirst = false
  /** The same when the parent first heard of something. It may only say so after it has given the lock back. */
  private isAhead = false
  constructor(private readonly rules: Rules) {
    this.parts = new PartRules(rules, PAGE)
  }
  add(note: Note): void {
    const { actor, kind, a, b, step } = note
    this.parts.add(note)
    const { holder } = this.parts.lock.owners
    if (kind === Happened.DIED && actor === PROGRAM) {
      this.isDead = true
      this.isHalf = holder === PROGRAM
    }
    if (holder === PARENT) this.wasFirst = this.hasBegun
    switch (kind) {
      case Saw.WORD:
        this.hasBegun ||= actor === PROGRAM
        return
      case Called.SLEEPS:
        this.hasSlept ||= actor === PARENT
        return
      case N.CHANGED:
        this.answer = a
        return this.answers(a === 0, `the change answered ${a} at step ${step}`)
      case N.TOLD:
        if (this.first.length === 0) this.isAhead = this.wasFirst
        this.first.push(a)
        return this.answers(b === Ready.In, `watch ${a} told of the events ${b} at step ${step}`)
      case N.HEARD:
        return this.answers(a === this.first.length, `epoll_wait answered ${a} at step ${step}`)
      case N.BURIED:
        return this.parts.buried(PROGRAM)
    }
  }
  private answers(isRight: boolean, what: string): void {
    this.rules.always(EpollProperty.ANSWERS, isRight, "a call gave a wrong answer", what)
  }
  /** Whether the change may have been made. It is one step under the lock, and only in the middle of that nobody can tell. */
  get changes(): readonly boolean[] {
    if (this.isHalf && this.hasBegun) return [false, true]
    return [this.hasBegun]
  }
  /** A change that was made came before the parent heard of something if the program had begun before that, and else after it. */
  isInTime({ isChanged, when }: Way): boolean {
    return !isChanged || this.isAhead === (when !== When.BEFORE_THE_CHANGE)
  }
  reaches({ isChanged, when }: Way): void {
    const isUnheard = this.isDead && this.answer === undefined
    if (isUnheard && this.isHalf && this.hasBegun && !isChanged)
      this.rules.sometimes(EpollMoment.UNDONE)
    if (isUnheard && isChanged) this.rules.sometimes(KEPT)
    if (this.hasSlept && when === When.AFTER_THE_CHANGE && isChanged)
      this.rules.sometimes(EpollMoment.WOKEN)
  }
}

export function check(
  rules: Rules,
  notes: readonly Note[],
  plan: EpollPlan,
  memory: SharedArrayBuffer,
  { later, wrong, left: { epolls, watches } }: Found,
): void {
  const story = new Story(rules)
  for (const note of notes) story.add(note)
  const ways = story.changes.flatMap((isChanged) => WHENS.map((when): Way => ({ isChanged, when })))
  const told = textOf([story.first as readonly number[]].concat(later))
  const could = ways
    .filter((way) => story.isInTime(way))
    .flatMap((way) => {
      const heard = hearings(plan, way.isChanged, way.when)
      return heard ? [{ way, heard: textOf(heard) }] : []
    })
  const fits = could.filter(({ heard }) => heard === told)
  rules.always(
    EpollProperty.TELLS,
    fits.length > 0,
    "the parent heard something else than the epoll has to tell",
    `it was ${told}, and not ${Array.from(new Set(could.map(({ heard }) => heard))).join(" or ")}`,
  )
  rules.always(
    EpollProperty.LEFT,
    epolls === 0 && watches === 0,
    "something is left of an epoll that nobody has",
    `${epolls} epolls and ${watches} watches`,
  )
  // Where both fit, nobody can tell which one it was.
  if (fits.length === 1) story.reaches(fits[0]!.way)
  story.parts.end(memory, wrong)
}

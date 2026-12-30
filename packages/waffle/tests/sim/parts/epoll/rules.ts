/** A change of an epoll is made as a whole or not at all, and whoever waits hears what is due. */
import { ModuleRows } from "../../../kernel/core.ts"
import { Ready } from "../../../../kernel/tables/process.ts"
import { Happened, type Note, type Rules } from "../../threads.ts"
import { Called } from "../calls.ts"
import { PartRules } from "../rules.ts"
import { hearings, untold, When, WHENS } from "./model.ts"
import { type EpollPlan, halfOf, N, PAGE, PARENT, PROGRAM, Saw, upperHalfOf } from "./plan.ts"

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
/** The parent ended while it was told of news, and the page took that back. Only a list has to come to this too. */
export const UNHEARD = "epoll.unheard"

/** What the program finds out when nobody runs any more. */
interface Found {
  /** What the epoll tells then, see `hearings`. */
  readonly later: readonly (readonly number[])[]
  /** What is left of it in the tables after its end. */
  readonly left: { readonly epolls: number; readonly watches: number }
}
const textOf = (all: readonly (readonly number[])[]): string =>
  all.map((numbers) => `[${numbers.toSorted((a, b) => a - b).join(" ")}]`).join(" ")

const { Epoll, EPOLL_BASE, MAX_EPOLLS } = ModuleRows
/** Who waits for an epoll. The page takes a program that sleeps there off this list when it ends, and that undoes nothing. */
function isOfWait(address: number): boolean {
  const at = address - EPOLL_BASE
  return at >= 0 && at < MAX_EPOLLS * Epoll.WORDS && at % Epoll.WORDS >= Epoll.Wait
}

class Story {
  readonly parts: PartRules
  private readonly first: number[] = []
  private answer: number | undefined
  private isDead = false
  private hasHeard = false
  private isBuried = false
  /** The program has changed something. To have had the lock says less, because it also takes that when it only waits for it. */
  private hasBegun = false
  /** The page has taken back what the one that ended was in the middle of. */
  private isUndone = false
  private hasSlept = false
  /** The program had changed something before the parent last had the lock. */
  private wasFirst = false
  /** The same when the parent first heard of something. It may only say so after it has given the lock back. */
  private isAhead = false
  constructor(
    private readonly rules: Rules,
    private readonly mortal: EpollPlan["ends"],
  ) {
    this.parts = new PartRules(rules, PAGE)
  }
  add(note: Note): void {
    const { actor, kind, a, b, d, step } = note
    this.parts.add(note)
    const { holder } = this.parts.lock.owners
    if (holder === PARENT) this.wasFirst = this.hasBegun
    switch (kind) {
      case Happened.DIED:
        this.isDead = true
        return
      case Saw.WORD:
        return this.changesWord(actor, a)
      case Called.SLEEPS:
        this.hasSlept ||= actor === PARENT
        return
      case N.CHANGED:
        this.answer = a
        return this.answers(a === 0, `the change answered ${a} at step ${step}`)
      case N.TOLD:
        if (this.first.length === 0) this.isAhead = this.wasFirst
        this.first.push(halfOf(a))
        return this.answers(
          b === Ready.In && halfOf(d) === upperHalfOf(halfOf(a)),
          `watch ${halfOf(a)}, with ${halfOf(d)} as the upper half, told of the events ${b} at step ${step}`,
        )
      case N.HEARD:
        this.hasHeard = true
        return this.answers(a === this.first.length, `epoll_wait answered ${a} at step ${step}`)
      case N.BURIED:
        this.isBuried = true
        return this.parts.buried(this.mortal!)
    }
  }
  private changesWord(actor: number, address: number): void {
    this.hasBegun ||= actor === PROGRAM
    this.isUndone ||= actor === PAGE && this.isDead && !this.isBuried && !isOfWait(address)
  }
  private answers(isRight: boolean, what: string): void {
    this.rules.always(EpollProperty.ANSWERS, isRight, "a call gave a wrong answer", what)
  }
  /** Whether the change was made. The page takes all of it back or nothing. */
  get isChanged(): boolean {
    return this.hasBegun && !(this.isUndone && this.mortal === PROGRAM)
  }
  /** The parent has ended before it had an answer. The core may have told it of something by then, but nobody knows of that. */
  get isUntold(): boolean {
    return this.isDead && this.mortal === PARENT && !this.hasHeard
  }
  get heard(): readonly number[] {
    return this.isUntold ? [] : this.first
  }
  get isUnheard(): boolean {
    return this.isUntold && this.isUndone
  }
  /** A change that was made came before the parent heard of something if the program had begun before that, and else after it. */
  isInTime(when: When): boolean {
    return !this.isChanged || this.isAhead === (when !== When.BEFORE_THE_CHANGE)
  }
  /** The parent may have heard of the first at any of these times. */
  end(times: readonly When[]): void {
    const { rules, isChanged, isUndone, isUnheard, answer, hasSlept, mortal } = this
    if (isUnheard) rules.sometimes(UNHEARD)
    if (isUndone && mortal === PROGRAM) rules.sometimes(EpollMoment.UNDONE)
    if (isChanged && answer === undefined) rules.sometimes(KEPT)
    const isNews =
      isChanged && times.length > 0 && times.every((when) => when === When.AFTER_THE_CHANGE)
    if (hasSlept && isNews) rules.sometimes(EpollMoment.WOKEN)
  }
}

interface Time {
  readonly when: When
  readonly heard: string
}
/** All that a parent can have heard that has said what it heard. */
const timesOf = (story: Story, plan: EpollPlan): readonly Time[] =>
  WHENS.filter((when) => story.isInTime(when)).flatMap((when) => {
    const heard = hearings(plan, story.isChanged, when, story.heard)
    return heard ? [{ when, heard: textOf(heard) }] : []
  })

export function check(
  rules: Rules,
  notes: readonly Note[],
  plan: EpollPlan,
  memory: SharedArrayBuffer,
  { later, left: { epolls, watches } }: Found,
): void {
  const story = new Story(rules, plan.ends)
  for (const note of notes) story.add(note)
  const told = textOf([story.heard].concat(later))
  const could = story.isUntold
    ? untold(plan, story.isChanged, story.isUnheard).map((heard) => ({ heard: textOf(heard) }))
    : timesOf(story, plan)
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
  story.end(fits.flatMap((fit) => ("when" in fit ? [fit.when] : [])))
  story.parts.end(memory)
}

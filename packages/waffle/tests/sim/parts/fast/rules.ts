/** What must hold for calls that take the lock by themselves, while one of those who make them is ended. */
import { IS_RETIRED } from "../../../../kernel/tables/store.ts"
import { NONE } from "../../../../kernel/tables/layout.ts"
import { LockProperty } from "../../lock/properties.ts"
import { Seen } from "../../lock/watch.ts"
import { Happened, type Note, type Rules } from "../../threads.ts"
import { PartRules } from "../rules.ts"
import { ByItself, COPY, type FastPlan, N, pageOf, PIPE, rowOfWorker, Saw, VICTIM } from "./plan.ts"

export const FastProperty = {
  /** Every call does what it says, unless the page has ended the one that makes it. */
  ANSWERS: "fast.answers",
  /** Only Workers that were told to stop hear that they have to. One that asks does nothing more then. */
  STOPPED: "fast.stopped",
  /** Everybody has what they had at the beginning, and the one that was ended has nothing. */
  LEFT: "fast.left",
} as const
/** A Worker heard in the middle of its calls that it has to stop. */
export const HEARD = "fast.heard"
/** The page undid a call that was half done. Only a list of orders has to come to it. */
export const UNDONE = "fast.undone"
/** Each of the two calls took the lock by itself. One that always goes the kernel's general way is not tested here. */
export const BY_ITSELF = { COPY: "fast.copy-by-itself", CLOSE: "fast.close-by-itself" } as const

export interface Process {
  readonly isRunning: boolean
  readonly open: readonly number[]
}
interface Left {
  readonly plan: FastPlan
  readonly memory: SharedArrayBuffer
  readonly processes: readonly Process[]
  /** The open file that everybody copies the descriptor of. */
  readonly file: number
}
/** Both ends of the pipe. */
const AT_FIRST = [PIPE, PIPE + 1]

class Story {
  readonly parts: PartRules
  /** Who was told to stop. From then on its process is over, and nobody needs an answer. */
  private readonly told = new Set<number>()
  /** Who has asked, and had to stop. */
  private readonly askedInVain = new Set<number>()
  isGivenUp = false
  /** What the copy of each Worker names, by the row of its process. */
  private readonly copies = new Map<number, number>()
  constructor(
    private readonly rules: Rules,
    private readonly page: number,
    private readonly file: number,
  ) {
    this.parts = new PartRules(rules, page)
  }
  add(note: Note): void {
    const { kind, a, b } = note
    if (kind === N.STOPPED) this.parts.lock.leaves(note)
    else this.parts.add(note)
    if (kind === Seen.MARK && b === IS_RETIRED) this.told.add(a - 1)
    if (kind === N.GIVEN_UP) this.isGivenUp = true
    if (kind === N.BURIED) this.parts.buried(VICTIM)
    if (kind === N.BURIED && a > 0) this.rules.sometimes(UNDONE)
    if (kind === Saw.AT_ONCE && note.actor !== this.page) this.notesAtOnce(a)
    if (kind === Saw.NAMES) this.copies.set(a, b)
    if (kind === N.COPIED || kind === N.CLOSED) this.answers(note)
    if (kind === N.STOPPED) this.stops(note)
    if (kind === N.ASKS && this.isOver(note.actor)) this.askedInVain.add(note.actor)
    if (kind === N.TIDIED) this.tidiesUp(note)
  }
  private notesAtOnce(changes: number): void {
    if (changes === ByItself.COPY) this.rules.sometimes(BY_ITSELF.COPY)
    if (changes === ByItself.CLOSE) this.rules.sometimes(BY_ITSELF.CLOSE)
  }
  private isOver(actor: number): boolean {
    return this.told.has(actor)
  }
  private answers({ actor, kind, a, step }: Note): void {
    if (this.isOver(actor)) return
    const isCopy = kind === (N.COPIED as number)
    this.rules.always(
      FastProperty.ANSWERS,
      a === (isCopy ? COPY : 0),
      "a call was refused for no reason",
      `Worker ${actor} was told ${a} at step ${step}`,
    )
    const names = this.copies.get(rowOfWorker(actor))
    this.rules.always(
      FastProperty.ANSWERS,
      names === (isCopy ? this.file : NONE),
      isCopy ? "the copy names another file" : "the copy is closed and still names a file",
      `that of Worker ${actor} names ${names} at step ${step}, and it is about ${this.file}`,
    )
  }
  private tidiesUp({ actor, step }: Note): void {
    this.rules.always(
      LockProperty.FREE,
      this.parts.lock.owners.holder !== actor,
      "a Worker finished tidying up with the lock still taken",
      `actor ${actor} at step ${step}`,
    )
    this.rules.always(
      FastProperty.STOPPED,
      !this.askedInVain.has(actor),
      "somebody asked whether it has to stop, and tidied up although it has to",
      `actor ${actor} at step ${step}`,
    )
  }
  private stops({ actor, step }: Note): void {
    this.rules.sometimes(HEARD)
    this.rules.always(
      FastProperty.STOPPED,
      this.isOver(actor),
      "a Worker was turned away that nobody had ended",
      `actor ${actor} at step ${step}`,
    )
  }
}

export function check(rules: Rules, notes: readonly Note[], left: Left): void {
  const { plan, memory, processes, file } = left
  const story = new Story(rules, pageOf(plan), file)
  for (const note of notes) story.add(note)
  // Nobody uses the tables of a system that was given up.
  if (story.isGivenUp) return story.parts.lock.end(true)
  const isGone = notes.some(({ actor, kind }) => actor === VICTIM && kind === Happened.DIED)
  for (const [worker, { isRunning, open }] of processes.entries()) {
    const isEnded = worker === VICTIM && isGone
    const had = isEnded ? [] : AT_FIRST
    rules.always(
      FastProperty.LEFT,
      isRunning !== isEnded && open.join() === had.join(),
      isEnded ? "something is left of an ended process" : "a process has other descriptors",
      `the one of Worker ${worker} has [${open.join()}]`,
    )
  }
  story.parts.end(memory)
}

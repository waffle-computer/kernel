/** Who waits for something that the page brings, also while a signal handler of theirs waits for something else. */
import type { Kernel } from "../core.ts"
import { P, ProcState } from "../tables/layout.ts"
import type { Question } from "../worker/task/questions.ts"

export interface Waiter {
  readonly question: Question
  readonly pid: number
  /** The newest question that a signal handler has asked while this one waited, or this one itself. */
  newest: number
}
/** An answer for a call whose handlers run, and ask something themselves. */
interface Kept {
  readonly waiter: Waiter
  readonly errno: number
}
interface Questions {
  readonly wakesAsker?: boolean
  stateOf(slot: number): number
  answer(question: Question, errno: number): boolean
}

export class Waiting {
  /** By process, the number of the last question that has come here. */
  private readonly heard = new Map<number, number>()
  /** By process, the number of the last one that was answered. */
  private readonly answered = new Map<number, number>()
  private readonly all = new Set<Waiter>()
  private kept: Kept[] = []

  constructor(
    private readonly kernel: Pick<Kernel, "proc" | "wakeProcess">,
    private readonly questions: Questions,
  ) {}

  of(question: Question): Waiter {
    const { slot, number, below = [] } = question
    this.heard.set(slot, number)
    for (const waiter of this.all)
      if (waiter.question.slot === slot && below.includes(waiter.question.number))
        waiter.newest = number
    const waiter = { question, pid: this.kernel.proc(slot, P.Pid), newest: number }
    this.all.add(waiter)
    return waiter
  }
  /** Keeps the answer for a call that can't see it before its handlers are over. */
  answer(waiter: Waiter, errno: number): void {
    const { question } = waiter
    if (this.questions.answer(question, errno)) {
      this.answered.set(question.slot, question.number)
      this.all.delete(waiter)
      // Rust wakes the asker when it publishes the answer.
      if (!this.questions.wakesAsker) this.kernel.wakeProcess(question.slot)
      return
    }
    if (this.has(waiter)) this.kept.push({ waiter, errno })
  }
  /** The page calls it now and then. */
  answerAgain(): void {
    for (const { waiter, errno } of this.kept.splice(0)) this.answer(waiter, errno)
  }
  /** Whether somebody still waits for this answer. Once nobody does, it stays so. */
  has(waiter: Waiter): boolean {
    const isWanted = this.lives(waiter) && this.isAsked(waiter)
    if (!isWanted) this.all.delete(waiter)
    return isWanted
  }
  private lives({ question: { slot }, pid }: Waiter): boolean {
    const { kernel } = this
    const state: ProcState = kernel.proc(slot, P.State)
    return (
      (state === ProcState.Running || state === ProcState.Ready) &&
      kernel.proc(slot, P.Pid) === pid &&
      kernel.proc(slot, P.Kill) === 0
    )
  }
  /** The row has room for one question. All that were asked from this one to `newest` are its own or those of its handlers. */
  private isAsked({ question: { slot, number }, newest }: Waiter): boolean {
    const state = this.questions.stateOf(slot)
    if (state === 0) return false
    const last = state > 0 ? state : (this.answered.get(slot) ?? 0)
    // The question itself is still on its way here, and says what waits below it.
    return (last >= number && last <= newest) || last > (this.heard.get(slot) ?? 0)
  }
}

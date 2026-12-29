/** What programs want from the page: it answers them in the tables. */
import { FIRST_PROCESS_LOAD } from "../core-ts/combined/kernel/memory.ts"
import { AskField, Head, LoadField } from "../core-ts/files/src/shared/layout.ts"
import type { Question } from "../core-ts/late/questions.ts"
import type { PageCore } from "./page.ts"

export class QuestionsInRust {
  readonly wakesAsker = true

  constructor(private readonly core: Pick<PageCore, "ask" | "kernel">) {}

  /** The page can see that a question is still outstanding even when the instance cannot answer it yet. */
  stateOf(slot: number): number {
    const { words, at } = this.core.kernel
    const row = at.base + Head.LOADS + (FIRST_PROCESS_LOAD + slot) * LoadField.WORDS
    return Atomics.load(words, row + AskField.STATE)
  }

  /** Wakes who has asked. False when this question isn't in the row, or when the page has no core yet. `Waiting` tries again then. */
  answer({ slot, number }: Question, errno: number): boolean {
    return this.core.ask((core) => core.answerQuestion(slot, number, errno)) ?? false
  }
}

/** What programs want from the page: it answers them in the tables. */
import type { Question } from "../core-ts/late/questions.ts"
import type { PageCore } from "./page.ts"

export class QuestionsInRust {
  constructor(private readonly core: Pick<PageCore, "ask">) {}

  /** Wakes who has asked. False when this question isn't in the row, or when the page has no core yet. `Waiting` tries again then. */
  answer({ slot, number }: Question, errno: number): boolean {
    return this.core.ask((core) => core.answerQuestion(slot, number, errno)) ?? false
  }
}

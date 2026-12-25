/** What programs want from the page: it answers them in the tables. */
import type { Question, Questions } from "../core-ts/late/questions.ts"
import type { PageCore } from "./page.ts"

export class QuestionsInRust {
  constructor(private readonly core: PageCore) {}

  /** The same questions, and Rust answers them, but for those that TypeScript has to. */
  beside(questions: Questions): Pick<Questions, "stateOf" | "answer"> {
    return {
      stateOf: (slot) => questions.stateOf(slot),
      answer: (question, errno) =>
        this.answer(question, errno) ?? questions.answer(question, errno),
    }
  }
  /** Wakes who has asked. False when this question isn't in the row. */
  answer({ slot, number }: Question, errno: number): boolean | undefined {
    return this.core.ask((core) => core.answerQuestion(slot, number, errno))
  }
}

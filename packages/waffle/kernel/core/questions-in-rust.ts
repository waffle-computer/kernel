/** What programs want from the page: it answers them in the tables. `undefined` when TypeScript has to do that. */
import type { Question } from "../core-ts/late/questions.ts"
import type { PageCore } from "./page.ts"

export class QuestionsInRust {
  constructor(private readonly core: PageCore) {}

  /** Wakes who has asked. False when nobody waits for this answer any more. */
  answer({ slot, number }: Question, errno: number): boolean | undefined {
    return this.core.ask((core) => core.answerQuestion(slot, number, errno))
  }
  /** Whether the thread with this number is still there and waits for it. */
  isOpen({ slot, number }: Question, pid: number): boolean | undefined {
    return this.core.ask((core) => core.stillAsks(slot, pid, number))
  }
}

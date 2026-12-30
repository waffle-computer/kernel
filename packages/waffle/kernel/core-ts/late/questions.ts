import { type Question, PendingQuestions, isErrno } from "../../worker/task/questions.ts"
/** The TypeScript store also has to record the wake word and read the answer itself. */
export class Questions extends PendingQuestions {
  /** Notes where the wake word of a process stands, so that a wait which begins now ends with the next wake-up. */
  note: (slot: number) => void = () => {}

  /** `BLOCK` until the page has answered. Then the errno, or `BLOCK` with a new question when what it brought is gone again. */
  ask(slot: number, ino: number, what: number, hash: number, more: Pick<Question, "name" | "source">): number {
    // First of all: an answer that comes after this moves the wake word, and the wait ends at once.
    this.note(slot)
    const state = this.stateFor(slot, what, hash)
    if (state > 0) return this.waitFor(slot)
    if (isErrno(state)) {
      this.withdraw(slot)
      return state
    }
    if (!this.tell) return 0
    this.send(this.tell, slot, ino, what, hash, more)
    return this.waitFor(slot)
  }

  /** The answer to a question about this name, or 0 when there is none. */
  answerFor(slot: number, parent: number, hash: number): number {
    const state = this.stateFor(slot, parent, hash)
    return isErrno(state) ? state : 0
  }
}

/**
 * What a process wants from the page and waits for: the contents of a file, or a name in a directory. Each process has
 * a row for one question. The question itself goes to the page as a message, and the answer comes back in the row.
 */
import { AskField, Head, LoadField } from "../files/src/shared/layout.ts"
import { BLOCK } from "../abi/calls.ts"

/** The rows of `Head.LOADS` for processes follow those for Workers. */
export const FIRST_PROCESS_ROW = 128

export interface Question {
  readonly slot: number
  readonly number: number
  /** The row of the file, or of the directory in which `name` is missing. Another file can have it by the time the page looks. */
  readonly ino: number
  /** The number of the file or directory, which no other one ever has. */
  readonly what: number
  /** The name that is missing. */
  readonly name?: string
  /** What stands for the contents that are missing. */
  readonly source?: Int32Array
}
const rowOf = (slot: number): number => Head.LOADS + (FIRST_PROCESS_ROW + slot) * LoadField.WORDS

export class Questions {
  /** Tells the page. Without one, nobody brings anything. */
  tell: ((question: Question) => void) | undefined
  /** Notes where the wake word of a process stands, so that a wait which begins now ends with the next wake-up. */
  note: (slot: number) => void = () => {}

  constructor(private readonly w: Int32Array) {}

  /** `BLOCK` until the page has answered. Then the errno, or `BLOCK` with a new question when what it brought is gone again. */
  ask(slot: number, ino: number, what: number, hash: number, more: Pick<Question, "name" | "source">): number {
    const { w } = this
    const row = rowOf(slot)
    // First of all: an answer that comes after this moves the wake word, and the wait ends at once.
    this.note(slot)
    const state = Atomics.load(w, row + AskField.STATE)
    const isSame = w[row + AskField.WHAT] === what && w[row + AskField.NAME] === hash
    if (isSame && state > 0) return BLOCK
    if (isSame && state < 0) {
      this.withdraw(slot)
      return state
    }
    if (!this.tell) return 0
    w[row + AskField.WHAT] = what
    w[row + AskField.NAME] = hash
    const number = Atomics.add(w, Head.QUESTIONS, 1) + 1
    Atomics.store(w, row + AskField.STATE, number)
    this.tell({ slot, number, ino, what, ...more })
    return BLOCK
  }
  /** The answer to a question about this name, or 0 when there is none. */
  answerFor(slot: number, parent: number, hash: number): number {
    const { w } = this
    const row = rowOf(slot)
    const state = Atomics.load(w, row + AskField.STATE)
    return state < 0 && w[row + AskField.WHAT] === parent && w[row + AskField.NAME] === hash ? state : 0
  }
  /** The process has its answer, or no longer wants one. */
  withdraw(slot: number): void {
    Atomics.store(this.w, rowOf(slot) + AskField.STATE, 0)
  }

  // For the page

  isOpen({ slot, number }: Question): boolean {
    return Atomics.load(this.w, rowOf(slot) + AskField.STATE) === number
  }
  /** False when nobody waits for this answer any more. */
  answer({ slot, number }: Question, errno: number): boolean {
    return Atomics.compareExchange(this.w, rowOf(slot) + AskField.STATE, number, errno) === number
  }
}

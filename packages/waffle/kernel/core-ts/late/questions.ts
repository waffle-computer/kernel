/**
 * What a process wants from the page and waits for: the contents of a file, or a name in a directory. Each process has
 * a row for one question. The question itself goes to the page as a message, and the answer comes back in the row.
 *
 * A signal handler can ask too, while the call that it interrupted still waits. Its question takes the row, and says which
 * others are still wanted. When it has its answer, the row belongs to the interrupted call again.
 */
import { Errno } from "../files/src/store.ts"
import { AskField, Head, LoadField } from "../files/src/shared/layout.ts"
import { BLOCK } from "../abi/calls.ts"
import { FIRST_PROCESS_LOAD } from "../combined/kernel/memory.ts"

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
  /** The numbers of the questions that wait below this one, because it comes from a signal handler. */
  readonly below?: readonly number[]
}
/** What the row held for a call whose handlers run. Until one of these asks something, that is still in the row. */
interface Aside {
  state: number
  what: number
  name: number
  isCovered: boolean
}
/** The page has brought something, and the process has to look again. In the row, 0 means that nobody waits. */
const LOOK_AGAIN = -Errno.AGAIN
const NOBODY = 0
const NO_SLOT = -1
const rowOf = (slot: number): number => Head.LOADS + (FIRST_PROCESS_LOAD + slot) * LoadField.WORDS

class PendingQuestions {
  /** Tells the page. Without one, nobody brings anything. */
  tell: ((question: Question) => void) | undefined

  /** Whose call has just been told to wait for the page. */
  private asker = NO_SLOT
  /** By process, those of the calls whose handlers run in this Worker, the outermost first. */
  private readonly aside = new Map<number, Aside[]>()

  constructor(private readonly w: Int32Array) {}

  /** Handlers run now, in the middle of a call that may wait for an answer. */
  putAside(slot: number): void {
    const aside = { state: NOBODY, what: 0, name: 0, isCovered: false }
    const below = this.aside.get(slot)
    if (below) below.push(aside)
    else this.aside.set(slot, [aside])
  }
  /** They are over, and the call goes on. */
  bringBack(slot: number): void {
    this.withdraw(slot)
    const below = this.aside.get(slot)
    below?.pop()
    if (below?.length === 0) this.aside.delete(slot)
  }
  /** The program of this process is another one now, and nothing goes on that the last one has begun. */
  forget(slot: number): void {
    this.aside.delete(slot)
    this.withdraw(slot)
  }

  /**
   * For a call in Rust: whether it has to wait before it is made again. It notes the wake word itself, and finds an errno
   * in the row.
   */
  request(slot: number, ino: number, what: number, hash: number, more: Pick<Question, "name" | "source">): boolean {
    const state = this.stateFor(slot, what, hash)
    if (isErrno(state)) return false
    if (state <= 0) {
      if (!this.tell) {
        this.put(slot, what, hash, more.source ? -Errno.IO : -Errno.NOENT)
        return false
      }
      this.send(this.tell, slot, ino, what, hash, more)
    }
    this.waitFor(slot)
    return true
  }
  protected send(
    tell: (question: Question) => void,
    slot: number,
    ino: number,
    what: number,
    hash: number,
    more: Pick<Question, "name" | "source">,
  ): void {
    const number = Atomics.add(this.w, Head.QUESTIONS, 1) + 1
    this.put(slot, what, hash, number)
    tell({ slot, number, ino, what, ...more, below: this.waitingBelow(slot) })
  }
  /** Writes the row of a process. What it held for a call whose handlers run comes back when they are over. */
  private put(slot: number, what: number, hash: number, state: number): void {
    const { w } = this
    const row = rowOf(slot)
    const last = this.lastAside(slot)
    const [lastWhat, lastName] = [w[row + AskField.WHAT]!, w[row + AskField.NAME]!]
    w[row + AskField.WHAT] = what
    w[row + AskField.NAME] = hash
    // In one step, because the page may answer the last question at any moment, and gives up what nobody asks for.
    const lastState = Atomics.exchange(w, row + AskField.STATE, state)
    if (last && !last.isCovered) Object.assign(last, { state: lastState, what: lastWhat, name: lastName, isCovered: true })
  }
  protected waitFor(slot: number): number {
    this.asker = slot
    return BLOCK
  }
  /** Whether the call of `slot` that has just answered `BLOCK` waits for the page. A wait for the disk, for example, doesn't. */
  takeAsker(slot: number): boolean {
    const isIt = this.asker === slot
    this.asker = NO_SLOT
    return isIt
  }
  /** The call went on without that wait. */
  goesOn(): void {
    this.asker = NO_SLOT
  }
  private lastAside(slot: number): Aside | undefined {
    return this.aside.get(slot)?.at(-1)
  }
  private waitingBelow(slot: number): readonly number[] {
    const below = this.aside.get(slot) ?? []
    return below.map(({ state }) => state).filter((state) => state > 0)
  }
  /** What the row says about this question, or 0 when it is about another one. */
  protected stateFor(slot: number, what: number, hash: number): number {
    const { w } = this
    const row = rowOf(slot)
    const last = this.lastAside(slot)
    if (last && !last.isCovered) return NOBODY
    const isSame = w[row + AskField.WHAT] === what && w[row + AskField.NAME] === hash
    return isSame ? Atomics.load(w, row + AskField.STATE) : NOBODY
  }
  /** The process has its answer, or no longer wants one. An interrupted call has the row back. */
  withdraw(slot: number): void {
    const { w } = this
    const row = rowOf(slot)
    const last = this.lastAside(slot)
    if (!last) return void Atomics.store(w, row + AskField.STATE, NOBODY)
    if (!last.isCovered) return
    last.isCovered = false
    w[row + AskField.WHAT] = last.what
    w[row + AskField.NAME] = last.name
    Atomics.store(w, row + AskField.STATE, last.state)
  }

  // For the page

  isOpen({ slot, number }: Question): boolean {
    return this.stateOf(slot) === number
  }
  /** The number of the question in the row, or below 0 while the process hasn't seen the answer. 0 when it wants nothing. */
  stateOf(slot: number): number {
    return Atomics.load(this.w, rowOf(slot) + AskField.STATE)
  }
  /** `errno` is 0 when the process has to look again. False when this question isn't in the row, see `Waiting`. */
  answer({ slot, number }: Question, errno: number): boolean {
    return Atomics.compareExchange(this.w, rowOf(slot) + AskField.STATE, number, errno || LOOK_AGAIN) === number
  }
}
const isErrno = (state: number): boolean => state < 0 && state !== LOOK_AGAIN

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

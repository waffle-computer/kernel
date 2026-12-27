/** What the page and a thread tell each other beside the messages of the Worker that runs in it. */
import type { MessagePort } from "node:worker_threads"
import type { Ask, Wish } from "./locks.ts"

/** What a thread is started with. */
export interface ThreadSetup {
  /** The module that a browser would start as a Worker. */
  readonly entry: string
  readonly control: MessagePort
  /** Where a `TableMessage` comes with the first folder of the computer that is mounted. */
  readonly folder: MessagePort
}
export type FromThread =
  | { readonly wish: Wish; readonly number: number }
  /** It gives this lock back, or doesn't want it any more. */
  | { readonly left: number }
  /** The text of an error that nobody in the thread has caught. It goes on after that, as a browser's Worker does. */
  | { readonly uncaught: string }
export interface ToThread {
  readonly number: number
  readonly isGiven: boolean
}

/** Asks on the other side of `control`. Both ends keep the order of the messages. */
export function askOver(control: MessagePort): Ask {
  const answers = new Map<number, (isGiven: boolean) => void>()
  let last = 0
  control.on("message", ({ number, isGiven }: ToThread) => {
    answers.get(number)?.(isGiven)
    answers.delete(number)
  })
  const tell = (message: FromThread): void => control.postMessage(message)
  return (wish, answer) => {
    const number = ++last
    answers.set(number, answer)
    tell({ wish, number })
    return () => {
      answers.delete(number)
      tell({ left: number })
    }
  }
}
/** Asks for a thread, and gives everything back once that has ended. */
export class Proxy {
  /** Of each wish, how to take it back. */
  private readonly leave = new Map<number, () => void>()
  private isOver = false
  constructor(
    private readonly ask: Ask,
    private readonly tell: (answer: ToThread) => void,
  ) {}
  hear(message: Exclude<FromThread, { uncaught: string }>): void {
    // The thread may have asked just before it ended.
    if (this.isOver) return
    if ("left" in message) return this.end(message.left)
    const { wish, number } = message
    const leave = this.ask(wish, (isGiven) => this.tell({ number, isGiven }))
    this.leave.set(number, leave)
  }
  private end(number: number): void {
    this.leave.get(number)?.()
    this.leave.delete(number)
  }
  /** Answers whether there was anything to give back. */
  endAll(): boolean {
    this.isOver = true
    const numbers = Array.from(this.leave.keys())
    for (const number of numbers) this.end(number)
    return numbers.length > 0
  }
}

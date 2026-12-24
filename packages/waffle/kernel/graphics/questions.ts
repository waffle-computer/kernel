/** A Worker's questions to the page about the graphics card. A process that waits for an answer makes its call again when it is there. */
import { appOf, type Kernel, P, type Task } from "../core.ts"
import {
  type Answer,
  Ask,
  type GraphicsReply,
  type GraphicsRequest,
  type News,
  type Question,
  Tell,
} from "./messages.ts"

/** A question of one or more processes. */
export interface Asked {
  answer: Answer | undefined
  readonly waiting: Set<number>
}
interface Open extends Asked {
  readonly kernel: Kernel
}
const open = new Map<number, Open>()
let questions = 0

const post = (message: GraphicsRequest): void => postMessage(message)
const tell = (graphics: News): void => post({ graphics })

function ask(kernel: Kernel, graphics: Question): Asked {
  const number = ++questions
  const asked: Open = { kernel, answer: undefined, waiting: new Set() }
  open.set(number, asked)
  post({ graphics, number })
  return asked
}
/** Which processes have connections that this Worker knows. */
export const known = new Map<number, unknown>()
/** What the calls of programs ask of the page. */
export const page = {
  known,
  open(kernel: Kernel, { slot, pid }: Pick<Task, "slot" | "pid">): Asked {
    const home = kernel.proc(slot, P.Home)
    return ask(kernel, { kind: Ask.Open, pid, slot: home, app: appOf(kernel, home) })
  },
  find: (kernel: Kernel, pid: number, id: number): Asked =>
    ask(kernel, { kind: Ask.Find, pid, id }),
  close: (pid: number, id: number): void => tell({ kind: Tell.Close, pid, id }),
}
/** For the Worker's `onmessage`. */
export function takeGraphics({ graphics, number }: GraphicsReply): void {
  const asked = open.get(number)
  if (!asked) return
  open.delete(number)
  asked.answer = graphics
  for (const slot of asked.waiting) asked.kernel.wakeProcess(slot)
}

/** A thread or process has ended. Its connection ends with the process. */
export function programEnded({ pid }: Task): void {
  if (known.delete(pid)) tell({ kind: Tell.Ended, pid })
}
/**
 * `p` goes on with another program, and its connection doesn't. Nobody has started that program yet, so the page hears this before
 * anything that it asks. Another Worker may know the connection of a process with threads.
 */
export function programReplaced(kernel: Kernel, { pid, slot }: Task): void {
  const isKnown = known.delete(pid)
  if (isKnown || kernel.hasThreads(slot)) tell({ kind: Tell.Replaced, pid })
}

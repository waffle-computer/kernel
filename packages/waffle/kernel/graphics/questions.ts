/** A Worker's questions to the page about the graphics card. A process that waits for an answer makes its call again when it is there. */
import { appOf, type Kernel, P, type Task } from "../core.ts"
import type { Connection } from "./connection.ts"
import {
  type Answer,
  Ask,
  type Gone,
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
  readonly question: Question
}
/** The connections of one process, by their numbers, and those that this Worker has asked about. */
type Connections = Map<number, Connection | Asked>
type Post = (message: GraphicsRequest) => void
const toNobody: Post = () => {}

export class Questions {
  private readonly asked = new Map<number, Open>()
  private readonly known = new Map<number, Connections>()
  private last = 0

  constructor(private post = toNobody) {}
  /** A Worker says how it reaches the page when it joins. Without a page there is no graphics card to ask about. */
  postWith(post: Post): void {
    this.post = post
  }

  /** The connections of a process that this Worker knows. */
  connectionsOf(pid: number): Connections {
    const found = this.known.get(pid)
    if (found) return found
    const made: Connections = new Map()
    this.known.set(pid, made)
    return made
  }

  // What the calls of programs ask and tell
  open(kernel: Kernel, { slot, pid }: Pick<Task, "slot" | "pid">): Asked {
    const home = kernel.proc(slot, P.Home)
    const { worker } = kernel
    const thread = kernel.proc(slot, P.Pid)
    const app = appOf(kernel, home)
    return this.ask(kernel, { kind: Ask.Open, pid, slot: home, app, by: slot, thread, worker })
  }
  find(kernel: Kernel, pid: number, id: number): Asked {
    return this.ask(kernel, { kind: Ask.Find, pid, id, worker: kernel.worker })
  }
  close({ worker }: Kernel, pid: number, id: number): void {
    this.connectionsOf(pid).delete(id)
    this.tell({ kind: Tell.Close, pid, id, worker })
  }

  /** For the Worker's `onmessage`. */
  hear(reply: GraphicsReply): void {
    if (!("number" in reply)) return this.drop(reply.graphics)
    const { graphics, number } = reply
    const asked = this.asked.get(number)
    if (!asked) return
    this.asked.delete(number)
    asked.answer = graphics
    // The program that waits for it finds it here, and needn't ask once more.
    const { kind, pid } = asked.question
    if (kind === Ask.Open && typeof graphics === "object")
      this.connectionsOf(pid).set(graphics.id, asked)
    for (const slot of asked.waiting) asked.kernel.wakeProcess(slot)
  }
  /** A call that still reads there keeps it until it returns. */
  private drop({ pid, id }: Gone): void {
    this.known.get(pid)?.delete(id)
  }

  /** A thread or process has ended. Its connection ends with the process. */
  programEnded({ slot, pid }: Task): void {
    for (const [number, { question }] of this.asked)
      if (question.kind === Ask.Open && question.by === slot) this.asked.delete(number)
    if (this.known.delete(pid)) this.tell({ kind: Tell.Ended, pid })
  }
  /** Whether a process that goes on with another program may have a connection. That one ends then. */
  losesConnection(kernel: Kernel, { pid, slot }: Task): boolean {
    return this.known.delete(pid) || kernel.hasThreads(slot)
  }
  /**
   * The last program of this process may have had a connection, and all of its threads have left. The Worker that starts the next
   * one says so before it does, so the page hears this before anything that the new program asks.
   */
  programReplaced({ pid }: Task): void {
    this.tell({ kind: Tell.Replaced, pid })
  }

  private ask(kernel: Kernel, question: Question): Asked {
    const number = ++this.last
    const asked: Open = { kernel, question, answer: undefined, waiting: new Set() }
    this.asked.set(number, asked)
    this.post({ graphics: question, number })
    return asked
  }
  private tell(graphics: News): void {
    this.post({ graphics })
  }
}
/** Those of this Worker. */
export const page = new Questions()

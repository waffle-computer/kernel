/** A Worker's questions to the page about the graphics card. A process that waits for an answer makes its call again when it is there. */
import { appOf } from "../tables/apps.ts"
import type { WorkerKernel as Kernel } from "../worker/task/binding.ts"
import { beganAt } from "../tables/commands.ts"
import { P } from "../tables/layout.ts"
import type { Task } from "../worker/task/task.ts"
import type { Connection } from "./connection.ts"
import {
  type Answer,
  Ask,
  type Gone,
  type GraphicsReply,
  type GraphicsRequest,
  type Image,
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
  /** The thread that opens a connection. */
  readonly by?: number
}
/** The connections of one process, by their numbers, and those that this Worker has asked about. */
type Connections = Map<number, Connection | Asked>
interface Known {
  readonly image: number
  readonly connections: Connections
}
type Caller = Pick<Task, "slot" | "pid">
type Post = (message: GraphicsRequest) => void
const toNobody: Post = () => {}

export class Questions {
  private readonly asked = new Map<number, Open>()
  private readonly known = new Map<number, Known>()
  private last = 0

  constructor(private post = toNobody) {}
  /** A Worker says how it reaches the page when it joins. Without a page there is no graphics card to ask about. */
  postWith(post: Post): void {
    this.post = post
  }

  /** What the caller runs now. */
  imageOf(kernel: Kernel, { slot, pid }: Caller): Image {
    return { pid, image: kernel.proc(kernel.proc(slot, P.Home), P.Executed) }
  }
  /** The connections of a program that this Worker knows. Those of the one before it are forgotten. */
  connectionsOf({ pid, image }: Image): Connections {
    const found = this.known.get(pid)
    if (found?.image === image) return found.connections
    const connections: Connections = new Map()
    this.known.set(pid, { image, connections })
    return connections
  }
  /** A call that still reads there keeps it until it returns. */
  forget({ pid, image, id }: Gone): void {
    const found = this.known.get(pid)
    if (found?.image !== image) return
    found.connections.delete(id)
    // The process may end in another Worker, so nobody would tell this one.
    if (found.connections.size === 0) this.known.delete(pid)
  }

  // What the calls of programs ask and tell
  open(kernel: Kernel, caller: Caller): Asked {
    const { slot } = caller
    const home = kernel.proc(slot, P.Home)
    const image = this.imageOf(kernel, caller)
    const { worker, words } = kernel
    const app = appOf(kernel, home)
    const began = beganAt(words, home)
    return this.ask(kernel, { kind: Ask.Open, ...image, slot: home, began, app, worker }, slot)
  }
  find(kernel: Kernel, image: Image, id: number): Asked {
    return this.ask(kernel, { kind: Ask.Find, ...image, id, worker: kernel.worker })
  }
  close(kernel: Kernel, caller: Caller, id: number): void {
    const gone = { ...this.imageOf(kernel, caller), id }
    this.forget(gone)
    const began = beganAt(kernel.words, kernel.proc(caller.slot, P.Home))
    this.tell({ kind: Tell.Close, ...gone, began, worker: kernel.worker })
  }

  /** For the Worker's `onmessage`. */
  hear(reply: GraphicsReply): void {
    if (!("number" in reply)) return this.forget(reply.graphics)
    const { graphics, number } = reply
    const asked = this.asked.get(number)
    if (!asked) return
    this.asked.delete(number)
    asked.answer = graphics
    // The program that waits for it finds it here, and needn't ask once more.
    const { question } = asked
    if (question.kind === Ask.Open && typeof graphics === "object")
      this.connectionsOf(question).set(graphics.id, asked)
    for (const slot of asked.waiting) asked.kernel.wakeProcess(slot)
  }

  /** A thread or process has ended. Its connection ends with the process. */
  programEnded({ slot, pid }: Task): void {
    for (const [number, { by }] of this.asked) if (by === slot) this.asked.delete(number)
    if (this.known.delete(pid)) this.tell({ kind: Tell.Ended, pid })
  }

  private ask(kernel: Kernel, question: Question, by?: number): Asked {
    const number = ++this.last
    const asked: Open = { kernel, question, by, answer: undefined, waiting: new Set() }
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

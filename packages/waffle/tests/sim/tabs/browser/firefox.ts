/** Firefox's exclusive lock on the site's storage. Web Locks are independent of it. */
import { type OpfsClient, TICKS_PER_MS, type World } from "../../engine.ts"
import { TIMES_MS } from "../times.ts"

type Task = () => void
type Post = (client: string, run: Task) => void
/** Whether a question about files that a clear has overtaken is refused, or waits for the end of the clear. */
export const REFUSES = "Firefox refuses a question about files"

export class FirefoxStorage {
  /** Each file manager owes CloseAll a reply, including a Worker that has parked its file. */
  private readonly users = new Set<OpfsClient>()
  private waiting: Task[] | undefined
  private finish: Task | undefined
  /** So many clears have begun. */
  private clears = 0

  constructor(private readonly world: World) {}

  /** A clear can overtake a question that is already on its way. Then it waits like every later one, unless `refuses` ends it. */
  request(post: (answer: Task) => void, answer: Task, refuses = (): boolean => false): void {
    const send = (): void => post(deliver)
    const deliver = (): void => {
      if (!this.waiting) return answer()
      if (!refuses()) this.waiting.push(send)
    }
    if (this.waiting) this.waiting.push(send)
    else send()
  }

  /** An open may take longer than a start waits for its first sign. The folder has its own queue. */
  open(client: string, ask: Task): void {
    const ms = TIMES_MS.sign[this.world.pick("sign", TIMES_MS.sign.length)]!
    if (!ms) return ask()
    this.world.perform({
      kind: "open database",
      queue: `open:${client}`,
      delay: ms * TICKS_PER_MS,
      run: ask,
    })
  }

  /**
   * A question about the folder or a file. What is under way when the client's file manager closes is refused with `undefined`, and with
   * `AbortError` when the manager was only being opened for it: `RejectCallback` in dom/fs/child/FileSystemRequestHandler.cpp and
   * `CloseAllReceived` in FileSystemBackgroundRequestHandler.cpp. `overtaken` hears that a clear began while the question was under way.
   */
  askFiles(client: OpfsClient, post: (answer: Task) => void, overtaken: () => void): Promise<void> {
    const isOpen = this.users.has(client)
    const { clears } = this
    return new Promise((resolve, reject) => {
      const answer = (): void => {
        if (this.clears > clears) overtaken()
        this.users.add(client)
        resolve()
      }
      const refuses = (): boolean => {
        overtaken()
        const isRefused = this.world.pick(REFUSES, 2) === 1
        if (isRefused) reject(isOpen ? undefined : new DOMException("a clear began", "AbortError"))
        return isRefused
      }
      this.request(post, answer, refuses)
    })
  }

  /** A pending transaction can end without either a completion or an abort event. The connection still gets close. */
  missesAnswer(): boolean {
    const silent = this.world.pick("Firefox drops a transaction reply", 2) === 0
    if (silent) this.world.note("the transaction gets no answer")
    return silent
  }

  begin(post: Post, closed: (name: string) => void, finish: Task): void {
    this.clears++
    this.waiting = []
    this.finish = finish
    for (const client of this.users) {
      post(client.name, () => this.close(client, closed))
    }
    this.tryFinish()
  }

  private close(client: OpfsClient, closed: (name: string) => void): void {
    if (client.holding) {
      client.closeAll()
      closed(client.name)
    }
    this.released(client)
  }

  /** Either the client answered, or it died and the browser has freed its last file. */
  released(client: OpfsClient): void {
    this.users.delete(client)
    this.tryFinish()
  }

  private tryFinish(): void {
    if (!this.finish || this.users.size > 0) return
    this.finish()
    this.finish = undefined
  }

  end(): void {
    const waiting = this.waiting!
    this.waiting = undefined
    for (const send of waiting) send()
  }
}

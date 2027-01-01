/** Firefox's exclusive lock on the site's storage. Web Locks are independent of it. */
import { type OpfsClient, TICKS_PER_MS, type World } from "../../engine.ts"
import { TIMES_MS } from "../times.ts"

type Task = () => void
type Post = (client: string, run: Task) => void

export class FirefoxStorage {
  /** Each file manager owes CloseAll a reply, including a Worker that has parked its file. */
  private readonly users = new Set<OpfsClient>()
  private waiting: Task[] | undefined
  private finish: Task | undefined

  constructor(private readonly world: World) {}

  /** A clear can overtake a question that is already on its way. Check again on delivery. */
  request(post: (answer: Task) => void, answer: Task): void {
    const send = (): void => post(deliver)
    const deliver = (): void => {
      if (this.waiting) this.waiting.push(send)
      else answer()
    }
    if (this.waiting) this.waiting.push(send)
    else send()
  }

  /** An open may take longer than a start waits for its first sign. The folder has its own queue. */
  open(client: string, ask: Task): void {
    const ms = TIMES_MS.sign[this.world.pick("sign", TIMES_MS.sign.length)]!
    if (!ms) return ask()
    this.world.perform({ kind: "open database", queue: `open:${client}`, delay: ms * TICKS_PER_MS, run: ask })
  }

  used(client: OpfsClient): void {
    this.users.add(client)
  }

  /** A pending transaction can end without either a completion or an abort event. The connection still gets close. */
  missesAnswer(): boolean {
    const silent = this.world.pick("Firefox drops a transaction reply", 2) === 0
    if (silent) this.world.note("the transaction gets no answer")
    return silent
  }

  /** An old folder still compares equal. Sometimes Firefox rejects its listing without even an error. */
  refusesListing(): boolean {
    return this.world.pick("Firefox refuses an old listing", 2) === 1
  }

  begin(post: Post, closed: (name: string) => void, finish: Task): void {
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

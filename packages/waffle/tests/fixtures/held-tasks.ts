import type { OriginTaskKind, OriginTasks } from "../../../../tools/waffle-sim/origin/tasks.ts"

interface HeldTask {
  readonly client: string
  readonly why: OriginTaskKind
  run(): void
}

/**
 * Keeps every browser task until the test runs it, in whichever order the test wants. News between
 * a client and the browser crosses at once, unless the test holds that too.
 */
export class HeldTasks implements OriginTasks {
  readonly waiting: HeldTask[] = []
  /** Kinds of news that wait for the test like any other task. */
  readonly heldNews = new Set<OriginTaskKind>()

  post(client: string, run: () => void, why: OriginTaskKind): void {
    this.waiting.push({ client, why, run })
  }

  relay(client: string, run: () => void, why: OriginTaskKind): void {
    if (this.heldNews.has(why)) this.waiting.push({ client, why, run })
    else run()
  }

  /** Run the oldest task of `client`, or its oldest of one kind. */
  run(client: string, why?: OriginTaskKind): void {
    const index = this.waiting.findIndex(
      (task) => task.client === client && (why === undefined || task.why === why),
    )
    if (index < 0) throw new Error(`${client} has no task waiting`)
    this.waiting.splice(index, 1)[0]!.run()
  }

  /** The clients with a task waiting, in the order the tasks were posted. */
  get clients(): string[] {
    return this.waiting.map(({ client }) => client)
  }
}

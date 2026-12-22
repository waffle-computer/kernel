import type { OriginTaskKind, OriginTasks } from "../../../../tools/waffle-sim/origin/tasks.ts"

interface HeldTask {
  readonly client: string
  readonly why: OriginTaskKind
  run(): void
}

/** Keeps every browser task until the test runs it, in whichever order the test wants. */
export class HeldTasks implements OriginTasks {
  readonly waiting: HeldTask[] = []

  post(client: string, run: () => void, why: OriginTaskKind): void {
    this.waiting.push({ client, why, run })
  }

  /** Run the oldest task of `client`. */
  run(client: string): void {
    const index = this.waiting.findIndex((task) => task.client === client)
    if (index < 0) throw new Error(`${client} has no task waiting`)
    this.waiting.splice(index, 1)[0]!.run()
  }

  /** The clients with a task waiting, in the order the tasks were posted. */
  get clients(): string[] {
    return this.waiting.map(({ client }) => client)
  }
}

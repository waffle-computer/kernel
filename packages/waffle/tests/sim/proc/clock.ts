import { TICKS_PER_MS, type Actor, type World } from "../simulator.ts"
import type * as runtimePage from "./runtime-page.ts"

export type PageActor = Actor<typeof runtimePage>

/** Far longer than any wait here takes, retries and all. */
const DEADLINE_MS = 120_000
/** The time a scenario takes, on the world's clock. */
export class Clock {
  constructor(private readonly world: World) {}

  pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.world.schedule("pause", ms * TICKS_PER_MS, resolve)
    })
  }

  within<T>(label: string, work: () => Promise<T>): Promise<T> {
    return this.world.within(label, DEADLINE_MS, work())
  }
}

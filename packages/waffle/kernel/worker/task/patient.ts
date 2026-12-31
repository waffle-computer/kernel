import { BLOCK } from "../../abi/calls.ts"

/** The first and the longest pause between two looks for an answer, in milliseconds. */
const PAUSE_MS = 1
const LONGEST_PAUSE_MS = 16

/** Work without a process shares one disk row. Wait by the clock because WebKit can lose a wake-up. */
export class DiskQueue {
  private last: Promise<void> = Promise.resolve()

  async patient(work: () => Promise<number>, progress: () => number): Promise<number> {
    const before = this.last
    let done = (): void => {}
    this.last = new Promise((resolve) => (done = resolve))
    await before
    try {
      for (let ms = PAUSE_MS; ; ms = Math.min(2 * ms, LONGEST_PAUSE_MS)) {
        const asked = progress()
        const result = await work()
        if (result !== BLOCK) return result
        // It got on. What it needed for that must not leave again before it looks.
        if (progress() !== asked) ms = PAUSE_MS
        await new Promise((resolve) => setTimeout(resolve, ms))
      }
    } finally {
      done()
    }
  }
}

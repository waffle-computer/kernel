/**
 * The page has a single row for disk requests. A blocked step keeps its turn until the disk answers. It waits for that answer and not
 * for a timer: a browser runs the timers of a hidden page once a second, and later once a minute.
 */
import { BLOCK } from "../../abi/calls.ts"
import { PAGE_OWNER } from "../../tables/layout.ts"
import { Head } from "../../tables/store.ts"
import { LockTaken } from "../../tables/lock.ts"
import { nextTurn } from "../../tables/sleep.ts"
import { NO_PROGRAM } from "../../worker/task/unfinished.ts"
import type { PageFilesInRust } from "../../core.ts"
import type { PageFiles } from "../page-files.ts"

/** WebKit can lose the wake-up, so the page also looks by itself. */
const FIRST_MS = 1
const LONGEST_MS = 16

type Step = () => number

function tryStep(step: Step): number | undefined {
  try {
    return step()
  } catch (error) {
    if (error instanceof LockTaken) return undefined
    throw error
  }
}

export class PageTurns {
  private previous: Promise<void> | undefined
  /** Set only after Rust has committed a part. The next turn keeps the original file and source. */
  private nextPart: Step | undefined

  constructor(
    private readonly files: PageFilesInRust,
    private readonly page: Pick<PageFiles, "lock" | "lastCalls" | "w">,
  ) {}

  /** Capture identity before the first wait. Rust checks it and the pending source on every part. */
  parts(row: number, source: Int32Array, bytes: Uint8Array, signal?: AbortSignal): Step {
    const { files } = this
    const part = { row, file: files.rows.identityOf(row), program: NO_PROGRAM, first: 0 }
    const contents = { source, bytes }
    const copy = (): number => {
      signal?.throwIfAborted()
      const next = files.sure(files.fill(part, contents))
      if (next <= 0) return next
      part.first = next
      this.nextPart = copy
      return 0
    }
    return copy
  }

  async run(work: Step): Promise<number> {
    const { page } = this
    for (;;) {
      const step = page.lastCalls.step(page.w, work)
      const previous = this.previous
      const turn = Promise.withResolvers<void>()
      this.previous = turn.promise
      await previous
      try {
        const result = await this.finish(step)
        if (!this.nextPart) return result
        // Queue the next part behind calls that arrived during this one, with its own disk budget and deadline.
        work = this.nextPart
      } catch (error) {
        // The next turn can use the same copy area. Return any uncommitted pages before letting it start.
        if (page.w[Head.HELD + PAGE_OWNER]) await this.releaseHeld()
        throw error
      } finally {
        this.nextPart = undefined
        turn.resolve()
        this.files.over()
      }
    }
  }

  private async releaseHeld(): Promise<void> {
    const { files, page } = this
    const isTooLate = page.lastCalls.waiting(page.w)
    await page.lock.whenFree(
      () => files.givePagesBack(),
      undefined,
      () => isTooLate(false),
    )
  }

  private async finish(step: Step): Promise<number> {
    const { files, page } = this
    const look = (): number | undefined => {
      // Also for a step that only waits, as for the disk Worker, which is ended then.
      files.mustBeWhole()
      return tryStep(step)
    }
    let delay = FIRST_MS
    /** How often in a row nothing was on its way from the disk, and nothing had come either: somebody else has to go on first. */
    let idle = 0
    for (;;) {
      const asked = files.asked
      const result = look() ?? (await page.lock.again(look))
      if (result !== BLOCK) return result
      // The last answer made progress. Look again before the disk can evict what it just brought.
      const hasAsked = files.asked !== asked
      if (hasAsked) delay = FIRST_MS
      const { awaited } = files
      idle = hasAsked || awaited ? 0 : idle + 1
      if (awaited) await page.lastCalls.change({ w: page.w, ...awaited }, delay)
      else if (idle <= 1) await nextTurn()
      else await new Promise((resolve) => setTimeout(resolve, delay))
      delay = Math.min(LONGEST_MS, delay * 2)
    }
  }
}
